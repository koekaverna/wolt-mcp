/**
 * Local preferences (not secrets): default delivery address, usual products per venue, things to avoid.
 * Stored as JSON in the state dir next to tokens.json; written atomically.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Favourite } from "./shopping.js";

export interface DefaultAddress {
  id: string;
  label?: string;
  address?: string;
  lat: number;
  lon: number;
}

export interface Preferences {
  version: 1;
  default_address?: DefaultAddress;
  /** venue slug -> usual products */
  favourites: Record<string, Favourite[]>;
  /** lower-case words or brands to avoid (matched against product name and category) */
  avoid: string[];
}

export class PrefStore {
  readonly path: string;
  private data: Preferences;

  constructor(private readonly stateDir: string) {
    this.path = join(stateDir, "preferences.json");
    this.data = this.load();
  }

  private load(): Preferences {
    try {
      const v = JSON.parse(readFileSync(this.path, "utf8")) as Partial<Preferences>;
      return { version: 1, favourites: v.favourites ?? {}, avoid: v.avoid ?? [], default_address: v.default_address };
    } catch {
      return { version: 1, favourites: {}, avoid: [] };
    }
  }

  get(): Preferences {
    return this.data;
  }

  favouritesFor(venueSlug: string): Favourite[] {
    return this.data.favourites[venueSlug] ?? [];
  }

  update(fn: (p: Preferences) => void): Preferences {
    const next: Preferences = JSON.parse(JSON.stringify(this.data)) as Preferences;
    fn(next);
    next.avoid = [...new Set(next.avoid.map((a) => a.trim().toLowerCase()).filter(Boolean))];
    for (const [k, v] of Object.entries(next.favourites)) if (!v.length) delete next.favourites[k];
    mkdirSync(this.stateDir, { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 1), "utf8");
    renameSync(tmp, this.path);
    this.data = next;
    return next;
  }
}
