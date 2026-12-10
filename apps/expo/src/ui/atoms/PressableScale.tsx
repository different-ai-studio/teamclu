import { forwardRef, useEffect, useRef, useState } from "react";
import {
  AccessibilityInfo,
  Animated,
  Pressable,
  type GestureResponderEvent,
  type PressableProps,
  type PressableStateCallbackType,
  type StyleProp,
  type View,
  type ViewStyle,
} from "react-native";

/**
 * Reduce Motion, read once and kept current. With it on, presses dim but
 * do not scale.
 */
let reduceMotion = false;
let reduceMotionWatched = false;
function watchReduceMotion(): void {
  if (reduceMotionWatched) return;
  reduceMotionWatched = true;
  try {
    void AccessibilityInfo.isReduceMotionEnabled?.()
      .then((value) => {
        reduceMotion = value;
      })
      .catch(() => {});
    AccessibilityInfo.addEventListener?.("reduceMotionChanged", (value: boolean) => {
      reduceMotion = value;
    });
  } catch {
    // Not available (tests, web): keep the default.
  }
}

// Unit tests mock react-native without `Animated`; fall back to a plain
// Pressable there so screens that use this atom still render.
const hasAnimated = typeof Animated?.createAnimatedComponent === "function";
const AnimatedPressable = hasAnimated ? Animated.createAnimatedComponent(Pressable) : Pressable;

export type PressableScaleProps = Omit<PressableProps, "style"> & {
  style?: StyleProp<ViewStyle> | ((state: PressableStateCallbackType) => StyleProp<ViewStyle>);
  /** Scale while held. 0.96 for buttons; closer to 1 for big cards. */
  pressedScale?: number;
  /** Opacity while held. */
  pressedOpacity?: number;
};

/**
 * A `Pressable` that answers the finger: it shrinks a little and dims while
 * held, springing back on release, on the native driver. The one press
 * feedback for buttons, tiles and chips, so every tap looks the same.
 *
 * Full-width list rows should not scale (the edges visibly move); give them
 * a pressed background instead.
 */
export const PressableScale = forwardRef<View, PressableScaleProps>(function PressableScale(
  {
    style,
    pressedScale = 0.96,
    pressedOpacity = 0.7,
    onPressIn,
    onPressOut,
    disabled,
    ...rest
  },
  ref,
) {
  if (!hasAnimated) {
    return (
      <Pressable
        ref={ref}
        disabled={disabled}
        onPressIn={onPressIn}
        onPressOut={onPressOut}
        style={style as PressableProps["style"]}
        {...rest}
      />
    );
  }
  return (
    <AnimatedPressableScale
      ref={ref}
      disabled={disabled}
      onPressIn={onPressIn}
      onPressOut={onPressOut}
      pressedOpacity={pressedOpacity}
      pressedScale={pressedScale}
      style={style}
      {...rest}
    />
  );
});

const AnimatedPressableScale = forwardRef<View, PressableScaleProps>(function AnimatedPressableScale(
  {
    style,
    pressedScale = 0.96,
    pressedOpacity = 0.7,
    onPressIn,
    onPressOut,
    disabled,
    ...rest
  },
  ref,
) {
  const progress = useRef(new Animated.Value(0)).current;
  const [pressed, setPressed] = useState(false);

  useEffect(() => {
    watchReduceMotion();
  }, []);

  const animateTo = (value: number) => {
    Animated.spring(progress, {
      toValue: value,
      useNativeDriver: true,
      speed: 40,
      bounciness: value === 0 ? 6 : 0,
    }).start();
  };

  const handlePressIn = (event: GestureResponderEvent) => {
    setPressed(true);
    animateTo(1);
    onPressIn?.(event);
  };
  const handlePressOut = (event: GestureResponderEvent) => {
    setPressed(false);
    animateTo(0);
    onPressOut?.(event);
  };

  const resolved = typeof style === "function" ? style({ pressed } as PressableStateCallbackType) : style;
  const scale = reduceMotion
    ? 1
    : progress.interpolate({ inputRange: [0, 1], outputRange: [1, pressedScale] });
  const opacity = progress.interpolate({ inputRange: [0, 1], outputRange: [1, pressedOpacity] });

  return (
    <AnimatedPressable
      ref={ref}
      disabled={disabled}
      onPressIn={handlePressIn}
      onPressOut={handlePressOut}
      style={[resolved, { opacity, transform: [{ scale }] }]}
      {...rest}
    />
  );
});
