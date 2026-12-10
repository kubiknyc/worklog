/**
 * ReadOnlyContext — true inside a section sheet whose report is not a draft
 * (§B.7). `SectionSheetScaffold` provides it; the shared field atoms read it so
 * a locked/submitted report cannot be edited no matter which sheet renders
 * them (MULT-58). `pointerEvents="none"` on the sheet body alone was not
 * enough: on web a TextInput still took keyboard focus and typing, which the
 * lifecycle guard then silently dropped.
 */
import { createContext, useContext } from 'react';

export const ReadOnlyContext = createContext(false);

export function useReadOnly(): boolean {
  return useContext(ReadOnlyContext);
}
