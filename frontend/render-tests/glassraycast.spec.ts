import { expect, test } from '@playwright/test';
import { openHarness } from './harness';

// Cinematic look: the recolour skips a glass layer per layer (its raycast colour is gone), while a continuous
// overlay keeps rendering. Glass meshes themselves are not drawn here (__hideGlassMeshes), so the frame is the raycast alone.
test('cinematic: a glass label layer loses its raycast colour, the continuous overlay keeps rendering', async ({ page }, info) => {
  await openHarness(page, { case: 'case-a', preset: 'cinematic', view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
  const r = await page.evaluate(async () => {
    const w = window as any;
    const nv = w.__nv;
    const host = w.__cineHost();
    const gl = nv.gl as WebGL2RenderingContext;
    const grab = async () => {
      nv.scene.renderAzimuth = 135; nv.scene.renderElevation = 20; nv.drawScene(); await host.whenSettled();
      nv.drawScene();
      const { width: gw, height: gh } = gl.canvas;
      const px = new Uint8Array(gw * gh * 4);
      gl.readPixels(0, 0, gw, gh, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return px;
    };
    const diff = (a: Uint8Array, b: Uint8Array) => {
      let n = 0;
      for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 40) n++;
      return n;
    };
    // FLAIR as a sparse overlay (only the bright oedema ring, transparent below cal_min) so it does not saturate the ray over the labels.
    const fv = nv.volumes[1];
    fv.colormap = 'winter'; fv.cal_min = 600; fv.cal_max = 800; fv.colormapType = 1;
    nv.updateGLVolume();
    await w.__setLayerOpacity('flair.nii.gz', 0.9);
    const both = await grab(); // flair + labels, both by raycast
    await w.__setGlass(true);
    w.__hideGlassMeshes();
    const flagged = await grab(); // labels flagged as glass, the glass itself not drawn
    await w.__setGlass(false); // flags off again
    const unflagged = await grab();
    await w.__setLayerOpacity('labels.nii.gz', 0);
    const labelHidden = await grab(); // reference: the label layer hidden in 3D
    await w.__setLayerOpacity('flair.nii.gz', 0);
    const none = await grab(); // reference: no overlay
    return {
      labelGone: diff(both, flagged), restored: diff(both, unflagged), vsHidden: diff(flagged, labelHidden), flair: diff(flagged, none),
    };
  });
  expect(r.labelGone, 'the label raycast colour is gone').toBeGreaterThan(200);
  expect(r.restored, 'clearing the glass restores the raycast colour').toBeLessThan(r.labelGone * 0.05);
  expect(r.vsHidden, 'flagged matches the label hidden (the AO bake may differ slightly)').toBeLessThan(r.labelGone * 0.1);
  expect(r.flair, 'the continuous overlay is still drawn').toBeGreaterThan(200);
});

// A drawing layer is not a glass layer: with a glass lesion on, its drawn voxels stay visible in 3D in both looks.
for (const preset of ['cinematic', 'planning-safe']) {
  test(`${preset}: drawn voxels stay visible next to a glass layer`, async ({ page }, info) => {
    await openHarness(page, { case: 'case-a', preset, view: 'render', theme: 'light', ...(info.project.name === 'gpu' ? { nozerofill: '1' } : {}) });
    const n = await page.evaluate(async () => {
      const w = window as any;
      const nv = w.__nv;
      const host = w.__cineHost?.();
      const gl = nv.gl as WebGL2RenderingContext;
      const grab = async () => {
        nv.scene.renderAzimuth = 135; nv.scene.renderElevation = 20; nv.drawScene();
        await host?.whenSettled();
        nv.drawScene();
        const px = new Uint8Array(gl.canvas.width * gl.canvas.height * 4);
        gl.readPixels(0, 0, gl.canvas.width, gl.canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, px);
        return px;
      };
      await w.__setGlass(true);
      w.__hideGlassMeshes();
      const before = await grab();
      const [nx, ny, nz] = nv.back.dims.slice(1, 4);
      nv.createEmptyDrawing();
      for (let z = nz / 2 - 6; z < nz / 2 + 6; z++) for (let y = ny / 2 - 6; y < ny / 2 + 6; y++) for (let x = nx / 2 - 6; x < nx / 2 + 6; x++) nv.drawBitmap[Math.floor(x) + Math.floor(y) * nx + Math.floor(z) * nx * ny] = 1;
      nv.drawOpacity = 1;
      nv.refreshDrawing(true);
      const after = await grab();
      let d = 0;
      for (let i = 0; i < after.length; i += 4) if (Math.abs(after[i] - before[i]) + Math.abs(after[i + 1] - before[i + 1]) + Math.abs(after[i + 2] - before[i + 2]) > 40) d++;
      return d;
    });
    expect(n, 'the drawn block changes the frame').toBeGreaterThan(100);
  });
}
