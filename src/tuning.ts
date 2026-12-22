import { Platform } from 'obsidian';

export interface Tuning {
  reconcileMinIntervalMs: number;
  configPollMs: number;
  exclusionsPollMs: number;
  shareStaggerMs: number;
}

const DESKTOP: Tuning = {
  reconcileMinIntervalMs: 60_000,
  configPollMs: 15_000,
  exclusionsPollMs: 60_000,
  shareStaggerMs: 0,
};

const MOBILE: Tuning = {
  reconcileMinIntervalMs: 10 * 60_000,
  configPollMs: 60_000,
  exclusionsPollMs: 5 * 60_000,
  shareStaggerMs: 1_500,
};

export function defaultSaverMode(): boolean {
  return Platform.isMobile;
}

export function tuningFor(saver: boolean): Tuning {
  return saver ? MOBILE : DESKTOP;
}
