// hls.js loader that answers `partykey:{iid}` key requests locally with the
// HKDF-derived item key; everything else goes to the network as usual.
// hls.js (1.7) loads AES-128 keys through `config.loader` with context.type "key".

import Hls from "hls.js/light";
import type { HlsConfig, Loader, LoaderCallbacks, LoaderConfiguration, LoaderContext } from "hls.js/light";
import type { Bytes } from "./crypto";

const PREFIX = "partykey:";

export type ItemKeySource = (iid: string) => Promise<Bytes>;

export function partyLoader(getKey: ItemKeySource): HlsConfig["loader"] {
  const Base = Hls.DefaultConfig.loader;

  return class PartyLoader extends Base {
    load(context: LoaderContext, config: LoaderConfiguration, callbacks: LoaderCallbacks<LoaderContext>): void {
      if (context.type !== "key" || !context.url.startsWith(PREFIX)) {
        super.load(context, config, callbacks);
        return;
      }
      const stats = this.stats;
      stats.loading.start = performance.now();
      getKey(context.url.slice(PREFIX.length)).then(
        (key) => {
          const now = performance.now();
          stats.loading.first = stats.loading.end = now;
          stats.loaded = stats.total = key.byteLength;
          // Copy so hls.js owns a standalone ArrayBuffer.
          callbacks.onSuccess({ url: context.url, data: key.slice().buffer }, stats, context, null);
        },
        (err) => {
          callbacks.onError({ code: 0, text: `key derivation failed: ${err}` }, context, null, stats);
        },
      );
    }
  } as unknown as new (config: HlsConfig) => Loader<LoaderContext>;
}

/**
 * hls.js settings for party playback. Playlists are EVENT type until the
 * upload finishes, which hls.js treats as live: start at 0 instead of the live
 * edge, and never jump forward to "catch up", since the relay decides the position.
 */
export function partyHlsConfig(getKey: ItemKeySource): Partial<HlsConfig> {
  return {
    loader: partyLoader(getKey),
    startPosition: 0,
    liveSyncDurationCount: 3,
    liveMaxLatencyDurationCount: Infinity,
  };
}
