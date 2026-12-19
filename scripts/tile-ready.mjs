import { setTimeout as delay } from 'node:timers/promises';

// waitForFunction's truthiness check can short-circuit on the Promise object.
// Await the IPC result on every poll and return the tile for assertions.
export async function waitForTile(page, workspaceId, predicate, timeout = 15000) {
  const end = Date.now() + timeout;
  let tiles;
  do {
    tiles = await page.evaluate(async id => {
      const result = await window.coco.bootstrap();
      if (!result.ok) throw new Error(result.error);
      return result.data.workspaces.find(w => w.id === (id || result.data.activeId))?.tiles || [];
    }, workspaceId);
    const ready = tiles.find(tile => tile.status === 'ready' && predicate(tile));
    if (ready) return ready;
    await delay(60);
  } while (Date.now() < end);
  throw new Error('Timed out waiting for tile: ' + JSON.stringify(tiles.map(t => [t.label, t.status, t.error])));
}
