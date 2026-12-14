import AsyncStorage from "@react-native-async-storage/async-storage";

/**
 * Whether the nav drawer's 更多 group is unfolded. Per device, like the
 * desktop's `moreNavExpanded`; collapsed until the user opens it once.
 */
const MORE_EXPANDED_KEY = "teamclu.navDrawer.moreExpanded.v1";

// Read once per launch so reopening the drawer paints the right state at once.
let cached: boolean | null = null;

export function cachedMoreExpanded(): boolean {
  return cached ?? false;
}

export async function loadMoreExpanded(): Promise<boolean> {
  if (cached !== null) return cached;
  try {
    cached = (await AsyncStorage.getItem(MORE_EXPANDED_KEY)) === "1";
  } catch {
    cached = false;
  }
  return cached;
}

export async function saveMoreExpanded(expanded: boolean): Promise<void> {
  cached = expanded;
  try {
    await AsyncStorage.setItem(MORE_EXPANDED_KEY, expanded ? "1" : "0");
  } catch {
    // Best-effort: the group still toggles for this launch.
  }
}
