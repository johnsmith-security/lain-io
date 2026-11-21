import { themedStyles } from '../theme/themedStyles';
// A small "in the Wired" light on someone's avatar. Renders nothing while they're offline or
// their presence is hidden from you. Place it inside a wrapper around the avatar (the avatar
// itself clips its children).
import React from 'react';
import { StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { usePresence } from '../db/hooks';
import { C } from '../theme/colors';

export function OnlineDot({ pub, style }: { pub: string | null; style?: StyleProp<ViewStyle> }) {
  const online = usePresence(pub);
  if (!online) return null;
  return <View style={[styles.dot, style]} accessibilityLabel="Online" />;
}

const styles = themedStyles(() => StyleSheet.create({
  dot: { position: 'absolute', right: -2, bottom: -2, width: 11, height: 11, borderRadius: 6, backgroundColor: C.green, borderWidth: 2, borderColor: C.panel, shadowColor: C.green, shadowOpacity: 0.9, shadowRadius: 4, elevation: 3 },
}));
