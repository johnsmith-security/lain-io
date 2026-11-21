// The native avatar (Filament) for the Lain tab on Android (docs/PLAN-3d-widget.md, phase 6): the
// same renderer and animation as the assistant panel, the live wallpaper and the widget. It reads
// Lain's state and her voice's mouth track natively, so it needs no props beyond its size.
import React from 'react';
import { Platform, StyleSheet, View, type ViewProps } from 'react-native';
import { requireNativeViewManager } from 'expo-modules-core';
import { LainAi } from '../../../modules/lain-ai/src';

type Props = ViewProps & { bust?: boolean };

/** True when this build has the native view (Android builds from 2026-11-21). */
export const hasNativeAvatar = Platform.OS === 'android' && (() => { try { return Boolean(LainAi?.hasAvatarView?.()); } catch { return false; } })();

const NativeView: React.ComponentType<Props> | null = hasNativeAvatar ? requireNativeViewManager<Props>('LainAi') : null;

export default function NativeAvatar({ stageHeight = 300, fill = false }: { stageHeight?: number; fill?: boolean }) {
  if (!NativeView) return null;
  return (
    <View style={[styles.stage, fill ? styles.fill : { height: stageHeight }]}>
      <NativeView style={styles.view} />
    </View>
  );
}

const styles = StyleSheet.create({
  stage: { overflow: 'hidden', borderRadius: 18 },
  fill: { flex: 1, borderRadius: 0 },
  view: { flex: 1 },
});
