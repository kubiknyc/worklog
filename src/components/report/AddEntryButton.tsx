/**
 * AddEntryButton — the dashed "+ Add …" row every list section sheet ends
 * with. Renders nothing on a read-only (non-draft) report (MULT-58): adding an
 * entry there would only produce a write the lifecycle guard drops.
 */
import { Ionicons } from '@expo/vector-icons';
import { Pressable, StyleSheet, Text } from 'react-native';

import { useTheme } from '../../theme';
import { useReadOnly } from '../ReadOnlyContext';

type Props = {
  /** Visible copy and accessibility label, e.g. "Add delivery". */
  readonly label: string;
  readonly onPress: () => void;
  readonly testID: string;
};

export function AddEntryButton({ label, onPress, testID }: Props) {
  const { colors, fonts } = useTheme();
  if (useReadOnly()) return null;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={testID}
      onPress={onPress}
      style={({ pressed }) => [
        styles.addBtn,
        { borderColor: colors.border },
        pressed && styles.pressed,
      ]}
    >
      <Ionicons name="add" size={18} color={colors.accent} />
      <Text style={[styles.addText, { color: colors.accent, fontFamily: fonts.ui.semibold }]}>
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  addBtn: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderRadius: 14,
    padding: 12,
  },
  addText: { fontSize: 14 },
  pressed: { opacity: 0.8 },
});
