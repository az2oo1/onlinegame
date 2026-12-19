import type { GameMetadata } from '@game-platform/protocol';
import type { GameModule } from './game-module.js';

export class GameRegistry {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly games = new Map<string, GameModule<any, any>>();

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  register(module: GameModule<any, any>): this {
    if (this.games.has(module.metadata.id)) {
      throw new Error(`Game "${module.metadata.id}" is already registered`);
    }
    this.games.set(module.metadata.id, module);
    return this;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  get(id: string): GameModule<any, any> | undefined {
    return this.games.get(id);
  }

  has(id: string): boolean {
    return this.games.has(id);
  }

  listMetadata(): GameMetadata[] {
    return Array.from(this.games.values(), (g) => g.metadata);
  }

  listIds(): string[] {
    return Array.from(this.games.keys());
  }
}
