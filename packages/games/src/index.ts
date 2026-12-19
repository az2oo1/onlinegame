import { GameRegistry } from '@game-platform/engine';
import { closeTabsGame } from './close-tabs.js';
import { stayAwakeGame } from './stay-awake.js';
import { timeStopperGame } from './time-stopper.js';

export { stayAwakeGame, type StayAwakeRoundState, type StayAwakePlayerProgress } from './stay-awake.js';
export { closeTabsGame, type CloseTabsRoundState, type CloseTabsPlayerProgress, type BrowserTabItem } from './close-tabs.js';
export { timeStopperGame, type TimeStopperRoundState, type TimeStopperPlayerProgress } from './time-stopper.js';

/**
 * Registers the default test games into a GameRegistry.
 * Add any new game plugin here (or register dynamically at boot) without touching the engine!
 */
export function createDefaultGameRegistry(): GameRegistry {
  return new GameRegistry()
    .register(timeStopperGame)
    .register(stayAwakeGame)
    .register(closeTabsGame);
}
