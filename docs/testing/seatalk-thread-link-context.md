# SeaTalk current-thread link context

## Behavior

SeaTalk callbacks retain the complete thread/root message ID in the inbound
conversation routing ID, while session titles intentionally show only eight
characters. Agents previously received no complete ID with which to link to the
current thread.

`ChannelDriver::conversation_context` defaults to `None`. SeaTalk implements it
for group threads, returning JSON with complete `group_id`, `thread_id` and a
URL-encoded `seatalk_thread_url`. The core prepends this metadata in both normal
and silently recorded inbound prompts, before history, quotes and user text:

```text
[Channel conversation metadata]
{"channel":"seatalk","group_id":"example-group","thread_id":"example-root-message","seatalk_thread_url":"https://link.seatalk.io/message/open?message_id=example-root-message"}
[End channel conversation metadata]
```

These are synthetic example IDs. The URL targets the thread root, whose message
ID equals the thread ID; it is not the current reply's message ID or callback
event ID. Agents should use the latest inbound metadata rather than old history
or the abbreviated session title.

## Boundaries

- No new API calls, history permissions, credentials, configuration or schema.
- Existing allowlists, dedup, reply routing and session titles are unchanged.
- Metadata is computed per inbound conversation, including when multiple
  external threads share one session; it is not cached in process environment.
- Metadata remains available if unread-history enrichment fails or is disabled.
- Metadata is added after empty-message admission. It is separate from unread
  history/content, so metadata alone does not make a bare @mention start a turn.
- IDs are JSON-escaped; the root ID is URL-encoded as one query value.
- Group-message links are not emitted for DMs or missing group/thread IDs.
- The default hook leaves other channels' prompts unchanged.

## Automated validation

From the repository root:

```sh
CI=1 node scripts/rust-cli.js test -p teamclu-gateway --locked --lib
CI=1 node scripts/rust-cli.js test -p amuxd --bin amuxd --locked channels::core::tests -- --test-threads=1
cargo fmt --check --manifest-path apps/desktop/Cargo.toml
git diff --check
```

The added regression tests cover complete root IDs, first mentions, URL/JSON
escaping, no DM/missing-ID links, empty-message admission, propagation into
storage and the agent prompt, and switching threads in a shared session.

## Live acceptance

Source/unit validation does not prove that a running installation has received
the change. After deploying the updated daemon:

1. @mention the bot in an existing group thread and ask for its link. Compare
   the returned URL against SeaTalk's copied root-message URL and open it.
2. Start a new root mention; its link must target the new root.
3. Repeat in two threads sharing a session with group-thread sessions disabled;
   each latest inbound metadata block must identify its own thread.
4. Confirm DM, bare @mention, quote/history and slash-command behavior remains
   unchanged. No additional history permission is required for linking.

Official references:
- https://open.seatalk.io/docs/seatalk_link
- https://open.seatalk.io/docs/Threading-Messages-in-Group-Chats
- https://open.seatalk.io/docs/event_new_mentioned_message_from_group_chat
