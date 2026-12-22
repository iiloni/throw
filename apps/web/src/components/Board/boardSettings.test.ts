import { beforeEach, describe, expect, it } from 'vitest';
import {
  BOARD_SETTINGS_KEY,
  boardOverridesKey,
  DEFAULT_BOARD_SETTINGS,
  effectiveSettings,
  mergeSettings,
  overrideTarget,
  parseOverrides,
  resetBoardSetting,
  setBoardSetting,
  setDefaultSetting,
  storedOverrides,
} from './boardSettings';

const stored = (key: string) => JSON.parse(localStorage.getItem(key) ?? 'null');

beforeEach(() => localStorage.clear());

describe('parseOverrides', () => {
  it('keeps each valid override and drops the rest field by field', () => {
    expect(
      parseOverrides({
        subtasksAsCards: true,
        heldColumn: 'sideways',
        cardSize: 'yes',
        backlogRail: 'bound',
        // Not a board's own: it draws every scrollbar in the app.
        scrollbars: false,
        retired: true,
      }),
    ).toEqual({ subtasksAsCards: true, backlogRail: 'bound' });
  });

  it('reads anything that is not an object as no overrides', () => {
    for (const value of [null, undefined, 'subtasksAsCards', 3, [true]])
      expect(parseOverrides(value)).toEqual({});
  });
});

describe('mergeSettings', () => {
  it('lays a board’s overrides over the default', () => {
    const defaults = { ...DEFAULT_BOARD_SETTINGS, zoneLabels: true };
    expect(mergeSettings(defaults, { subtasksAsCards: true, zoneLabels: false })).toEqual({
      ...defaults,
      subtasksAsCards: true,
      zoneLabels: false,
    });
    expect(mergeSettings(defaults, {})).toEqual(defaults);
  });
});

describe('overrideTarget', () => {
  it('lets a project board set its own and keeps the workspace board on the default', () => {
    expect(overrideTarget({ id: 'p1' })).toBe('p1');
    expect(overrideTarget({ id: 'workspace:w1', members: [] })).toBeNull();
    expect(overrideTarget(undefined)).toBeNull();
    expect(overrideTarget({ id: '' })).toBeNull();
  });
});

describe('stored settings', () => {
  it('follows the default until a board sets its own', () => {
    setDefaultSetting('subtasksAsCards', true);
    expect(effectiveSettings('p1').subtasksAsCards).toBe(true);
    setBoardSetting('p1', 'subtasksAsCards', false);
    expect(effectiveSettings('p1').subtasksAsCards).toBe(false);
    expect(effectiveSettings('p2').subtasksAsCards).toBe(true);
    expect(effectiveSettings(null).subtasksAsCards).toBe(true);
    // Only the override is kept under the board's key.
    expect(stored(boardOverridesKey('p1'))).toEqual({ subtasksAsCards: false });
    expect(stored(BOARD_SETTINGS_KEY)).toMatchObject({ subtasksAsCards: true });
  });

  it('keeps an override at the default’s value when the default later changes', () => {
    setBoardSetting('p1', 'cardSize', false);
    setDefaultSetting('cardSize', true);
    expect(effectiveSettings('p1').cardSize).toBe(false);
    expect(effectiveSettings('p2').cardSize).toBe(true);
  });

  it('resets one setting, or all of a board’s, to the default', () => {
    setBoardSetting('p1', 'zoneLabels', true);
    setBoardSetting('p1', 'heldColumn', 'full');
    resetBoardSetting('p1', 'zoneLabels');
    expect(storedOverrides('p1')).toEqual({ heldColumn: 'full' });
    expect(effectiveSettings('p1').zoneLabels).toBe(false);
    resetBoardSetting('p1');
    expect(storedOverrides('p1')).toEqual({});
    expect(effectiveSettings('p1')).toEqual(DEFAULT_BOARD_SETTINGS);
  });

  it('reads a deleted or unknown project as following the default', () => {
    setDefaultSetting('surfaces', false);
    expect(effectiveSettings('never-seen')).toEqual({ ...DEFAULT_BOARD_SETTINGS, surfaces: false });
    expect(storedOverrides('never-seen')).toEqual({});
  });

  it('survives unreadable stored values, falling back field by field', () => {
    localStorage.setItem(BOARD_SETTINGS_KEY, '{');
    localStorage.setItem(boardOverridesKey('p1'), '{');
    expect(effectiveSettings('p1')).toEqual(DEFAULT_BOARD_SETTINGS);
    localStorage.setItem(
      boardOverridesKey('p1'),
      JSON.stringify({ closedRail: 'bound', cardPriority: 'on' }),
    );
    expect(effectiveSettings('p1')).toEqual({ ...DEFAULT_BOARD_SETTINGS, closedRail: 'bound' });
  });

  it('hands back the same settings while nothing stored changes', () => {
    setBoardSetting('p1', 'zoneLabels', true);
    const first = effectiveSettings('p1');
    expect(effectiveSettings('p1')).toBe(first);
    setDefaultSetting('cardSize', true);
    expect(effectiveSettings('p1')).not.toBe(first);
    expect(effectiveSettings('p1')).toMatchObject({ zoneLabels: true, cardSize: true });
  });
});
