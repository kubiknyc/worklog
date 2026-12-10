/**
 * MULT-58: every section sheet on a submitted/locked report must be inert —
 * not just pointer-blocked. On web, `pointerEvents="none"` let a TextInput take
 * keyboard focus and typing, and a focused Pressable still fires on Enter, so
 * an edit appeared on screen and was then silently dropped by the lifecycle
 * guard. This walks all ten sheets with real content and asserts the whole
 * contract: no editable field, no add/remove/none control, every remaining
 * control disabled.
 */
import { render } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { TextInput } from 'react-native';

import { ThemeProvider } from '../../theme';
import './sectionDraftTestUtils';

jest.mock('../../data', () => ({
  useRepository: () => ({ updateSection: jest.fn().mockResolvedValue(undefined) }),
}));

// eslint-disable-next-line import/first
import { CrewWorkSheet } from './CrewWorkSheet';
// eslint-disable-next-line import/first
import { DelaysSectionSheet } from './DelaysSectionSheet';
// eslint-disable-next-line import/first
import { DeliveriesSectionSheet } from './DeliveriesSectionSheet';
// eslint-disable-next-line import/first
import { EquipmentSectionSheet } from './EquipmentSectionSheet';
// eslint-disable-next-line import/first
import { InspectionsSectionSheet } from './InspectionsSectionSheet';
// eslint-disable-next-line import/first
import { NotesSectionSheet } from './NotesSectionSheet';
// eslint-disable-next-line import/first
import { RfisSectionSheet } from './RfisSectionSheet';
// eslint-disable-next-line import/first
import { SafetySectionSheet } from './SafetySectionSheet';
// eslint-disable-next-line import/first
import { VisitorsSectionSheet } from './VisitorsSectionSheet';
// eslint-disable-next-line import/first
import { WeatherSectionSheet } from './WeatherSectionSheet';

const base = { visible: true, reportId: 'r1', onClose: jest.fn() } as const;

const SHEETS: readonly [string, (readOnly: boolean) => ReactElement][] = [
  [
    'crew & work',
    (readOnly) => (
      <CrewWorkSheet
        {...base}
        readOnly={readOnly}
        initialCrew={{
          rows: [
            { id: 'c1', trade: 'Electrical', headcount: 3, hours: 8, is_carried_forward: false },
          ],
        }}
        initialWork={{ rows: [{ id: 'w1', trade: 'Electrical', area: 'L2', note: 'Rough-in' }] }}
      />
    ),
  ],
  [
    'weather',
    (readOnly) => (
      <WeatherSectionSheet
        {...base}
        readOnly={readOnly}
        initialWeather={{
          report_id: 'r1',
          weather_source: 'manual',
          auto_condition: 'rain',
          auto_temp_f: 52,
          override_condition: 'fog',
          override_temp_f: 50,
        }}
      />
    ),
  ],
  [
    'deliveries',
    (readOnly) => (
      <DeliveriesSectionSheet
        {...base}
        readOnly={readOnly}
        initial={{
          entries: [{ id: 'd1', supplier: 'ACME', material: 'Rebar', quantity: 2, unit: 'loads' }],
        }}
      />
    ),
  ],
  [
    'equipment',
    (readOnly) => (
      <EquipmentSectionSheet
        {...base}
        readOnly={readOnly}
        initial={{ rows: [{ id: 'e1', name: 'Lift', status: 'working', on_site: true }] }}
      />
    ),
  ],
  [
    'inspections',
    (readOnly) => (
      <InspectionsSectionSheet
        {...base}
        readOnly={readOnly}
        initial={{
          entries: [{ id: 'i1', agency: 'DOB', inspector: 'Lee', result: 'passed', note: 'ok' }],
        }}
      />
    ),
  ],
  [
    'safety',
    (readOnly) => (
      <SafetySectionSheet
        {...base}
        readOnly={readOnly}
        initial={{
          rows: [{ id: 's1', obs_type: 'ppe', description: 'Hard hats on', is_incident: false }],
        }}
      />
    ),
  ],
  [
    'delays',
    (readOnly) => (
      <DelaysSectionSheet
        {...base}
        readOnly={readOnly}
        initial={{
          rows: [
            {
              id: 'y1',
              cause: 'weather',
              responsible_party: 'Owner',
              duration_hours: 2,
              is_ongoing: false,
              note: 'Rain',
            },
          ],
        }}
      />
    ),
  ],
  [
    'visitors',
    (readOnly) => (
      <VisitorsSectionSheet
        {...base}
        readOnly={readOnly}
        initial={{ entries: [{ id: 'v1', name: 'Ann', role: 'owner', time: '09:00' }] }}
      />
    ),
  ],
  [
    'rfis',
    (readOnly) => (
      <RfisSectionSheet
        {...base}
        readOnly={readOnly}
        initial={{
          entries: [{ id: 'q1', title: 'Beam size', trade: null, needs_answer_from: 'Architect' }],
        }}
      />
    ),
  ],
  [
    'general notes',
    (readOnly) => (
      <NotesSectionSheet {...base} readOnly={readOnly} initial={{ text: 'Quiet day' }} />
    ),
  ],
];

const ADD_OR_REMOVE = /^(Add|Remove) /;

describe.each(SHEETS)('%s sheet', (_name, sheet) => {
  it('is fully inert when read-only (MULT-58)', () => {
    const view = render(<ThemeProvider>{sheet(true)}</ThemeProvider>);

    for (const input of view.UNSAFE_queryAllByType(TextInput)) {
      expect(input.props.editable).toBe(false);
    }
    expect(view.queryAllByLabelText(ADD_OR_REMOVE)).toHaveLength(0);
    expect(view.queryAllByTestId(/-(add|none)$/)).toHaveLength(0);
    // Whatever stays visible (chips, steppers, switches) must refuse a press —
    // a keyboard Enter on a focused Pressable bypasses pointerEvents.
    for (const control of view.UNSAFE_queryAllByProps({ accessibilityRole: 'button' })) {
      const label = String(control.props.accessibilityLabel ?? '');
      if (label === 'Done' || label === 'Dismiss') continue; // closing stays allowed
      expect(control.props.accessibilityState?.disabled ?? control.props.disabled).toBe(true);
    }
    for (const toggle of view.UNSAFE_queryAllByProps({ accessibilityRole: 'switch' })) {
      expect(toggle.props.disabled).toBe(true);
    }
  });

  it('stays editable for a draft', () => {
    const view = render(<ThemeProvider>{sheet(false)}</ThemeProvider>);

    for (const input of view.UNSAFE_queryAllByType(TextInput)) {
      expect(input.props.editable).not.toBe(false);
    }
  });
});
