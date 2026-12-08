import { createExpoMqttAdapter, type ExpoMqttAdapter } from "./expo-mqtt";
import { topicMatches } from "./topic-match";

export type ConnectionState = "connecting" | "connected" | "disconnected";

export type TopicHandler = (payload: Uint8Array, topic: string) => void;

export type TeamMqttClient = {
  start: () => Promise<void>;
  subscribe: (filter: string, handler: TopicHandler) => () => void;
  publish: (topic: string, payload: Uint8Array, retain?: boolean) => Promise<void>;
  onConnectionState: (listener: (state: ConnectionState) => void) => () => void;
  /**
   * The app came back to the foreground. A dropped client may be sitting in a
   * backoff wait of up to 30s; reconnect now instead. A live client is left
   * alone — unless the app was suspended long enough for the socket to have
   * gone half-open (iOS freezes the process; the broker drops the session
   * after 1.5× keepalive, but the client still reads "connected" and nothing
   * arrives). Then it is torn down and reconnected, and the "connected" edge
   * that follows makes open screens fill the gap.
   */
  resume: (options?: { suspendedForMs?: number }) => void;
  dispose: () => Promise<void>;
};

type Deps = {
  adapter?: ExpoMqttAdapter;
  url: string;
  username: string;
  password: string;
  clientId: string;
  /**
   * Fresh broker password for a reconnect. The password is the Supabase access
   * token, which expires, so a reconnect an hour in must not reuse the one the
   * client started with. Falls back to `password`.
   */
  refreshPassword?: () => Promise<string | null>;
  /** Reconnect delay for the given attempt (1-based). Tests pass 0. */
  reconnectDelayMs?: (attempt: number) => number;
  /**
   * A suspension at least this long makes a "connected" client suspect on
   * resume. Defaults to the keepalive: past it the broker may already have
   * dropped the session without the client hearing about it.
   */
  suspectHalfOpenAfterMs?: number;
};

const MAX_RECONNECT_DELAY_MS = 30_000;

/**
 * MQTT keepalive, seconds. Short enough that a dead socket is noticed (and the
 * broker drops a vanished client) within ~45s rather than the 135s the old 90s
 * default allowed; long enough not to matter for battery.
 */
export const MQTT_KEEPALIVE_SECONDS = 30;

/**
 * Exponential backoff with jitter (50–100% of the step), so a broker restart
 * doesn't get every client of the deployment back in the same instant.
 */
export function defaultReconnectDelayMs(attempt: number, random: () => number = Math.random): number {
  const step = Math.min(1000 * 2 ** (attempt - 1), MAX_RECONNECT_DELAY_MS);
  return Math.round(step * (0.5 + random() * 0.5));
}

export function createTeamMqttClient(deps: Deps): TeamMqttClient {
  const adapter = deps.adapter ?? createExpoMqttAdapter();
  const handlers = new Map<string, Set<TopicHandler>>();
  const brokerSubscriptions = new Set<string>();
  let messageUnsubscribe: (() => void) | null = null;
  // The current state, replayed to every new listener. Screens subscribe after
  // `start()` has already connected; forwarding only future changes left the
  // daemon pill (and session detail) on "disconnected" for a live connection.
  let connectionState: ConnectionState = "disconnected";
  const stateListeners = new Set<(state: ConnectionState) => void>();
  const setConnectionState = (next: ConnectionState) => {
    if (next === connectionState) return;
    connectionState = next;
    for (const listener of stateListeners) listener(next);
  };
  // The broker drops a connection for plenty of ordinary reasons — a network
  // switch, the app backgrounded, another client taking the id — and nothing
  // below the adapter reconnects, so a dropped client stayed offline until the
  // app was restarted. Once `start()` has connected, a drop schedules a
  // reconnect with backoff until it succeeds or the client is disposed.
  let started = false;
  let disposed = false;
  let reconnecting = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  const reconnectDelayMs = deps.reconnectDelayMs ?? defaultReconnectDelayMs;

  const connectOnce = async (password: string) => {
    await adapter.connect({
      url: deps.url,
      options: {
        clientId: deps.clientId,
        username: deps.username,
        password,
        clean: true,
        reconnectPeriod: 0,
        keepalive: MQTT_KEEPALIVE_SECONDS,
      },
    });
  };

  const scheduleReconnect = () => {
    if (!started || disposed || reconnecting || reconnectTimer) return;
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void reconnect();
    }, reconnectDelayMs(reconnectAttempt));
  };

  const reconnect = async () => {
    if (disposed) return;
    reconnecting = true;
    try {
      const password = (await deps.refreshPassword?.().catch(() => null)) ?? deps.password;
      if (disposed) return;
      await connectOnce(password);
      if (disposed) {
        await adapter.disconnect().catch(() => {});
        return;
      }
      reconnectAttempt = 0;
      // A new connection starts with no subscriptions (clean session). Restore
      // them before announcing "connected": listeners refetch history on that
      // edge, and an event landing between the refetch and the SUBSCRIBE would
      // otherwise be lost.
      await Promise.allSettled(
        [...brokerSubscriptions].map((filter) => adapter.subscribe(filter)),
      );
      if (disposed) return;
      setConnectionState("connected");
    } catch {
      setConnectionState("disconnected");
      reconnecting = false;
      scheduleReconnect();
      return;
    }
    reconnecting = false;
  };

  const suspectHalfOpenAfterMs = deps.suspectHalfOpenAfterMs ?? MQTT_KEEPALIVE_SECONDS * 1000;

  // Tear down a connection that may be half-open and build a fresh one. The
  // "disconnected" → "connected" edge is what open screens treat as a
  // reconnect, so they refetch what was missed.
  const forceReconnect = async () => {
    reconnecting = true;
    setConnectionState("disconnected");
    await adapter.disconnect().catch(() => {});
    reconnecting = false;
    if (disposed) return;
    await reconnect();
  };

  adapter.onConnectionState((next) => {
    setConnectionState(next);
    if (next === "disconnected") scheduleReconnect();
  });

  function dispatch(message: { topic: string; payload: Uint8Array }) {
    for (const [filter, set] of handlers) {
      if (topicMatches(filter, message.topic)) {
        for (const handler of set) {
          handler(message.payload, message.topic);
        }
      }
    }
  }

  return {
    async start() {
      messageUnsubscribe = adapter.onMessage(dispatch);
      // Started before the first connect resolves: a launch without network
      // must keep retrying, not leave the app offline until it is restarted.
      started = true;
      try {
        await connectOnce(deps.password);
      } catch (error) {
        setConnectionState("disconnected");
        scheduleReconnect();
        throw error;
      }
      // A resolved connect is a connection, whether or not the adapter said so.
      setConnectionState("connected");
    },
    subscribe(filter, handler) {
      let set = handlers.get(filter);
      if (!set) {
        set = new Set();
        handlers.set(filter, set);
      }
      set.add(handler);

      if (!brokerSubscriptions.has(filter)) {
        brokerSubscriptions.add(filter);
        void adapter.subscribe(filter).catch(() => {
          // best-effort; surface via connection state if needed
        });
      }

      return () => {
        const current = handlers.get(filter);
        current?.delete(handler);
        if (current && current.size === 0) {
          handlers.delete(filter);
          // Note: we don't unsubscribe from the broker on the last handler
          // removal because the same filter often comes back moments later
          // (route re-entry). Broker subs are torn down on dispose.
        }
      };
    },
    publish(topic, payload, retain = false) {
      return adapter.publish(topic, payload, retain);
    },
    onConnectionState(listener) {
      stateListeners.add(listener);
      listener(connectionState);
      return () => {
        stateListeners.delete(listener);
      };
    },
    resume(options) {
      if (!started || disposed || reconnecting) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      reconnectAttempt = 0;
      if (connectionState === "connected") {
        const suspendedForMs = options?.suspendedForMs ?? 0;
        if (suspendedForMs < suspectHalfOpenAfterMs) return;
        void forceReconnect();
        return;
      }
      void reconnect();
    },
    async dispose() {
      disposed = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      messageUnsubscribe?.();
      messageUnsubscribe = null;
      handlers.clear();
      brokerSubscriptions.clear();
      await adapter.disconnect();
    },
  };
}
