// Extension point for external generative video models (text→video, image
// animation, 3D characters). Ships disabled on purpose: nothing here pretends
// to be a model.
//
// To enable a provider:
//   1. implement `generateVideo()` below for your provider's API
//   2. export it and call it from a new branch in lib/pipeline.mjs
//   3. keep output licensing in mind — you own the responsibility, not this app
//
// Environment variables are only read when the function is called, so the
// server runs fine without any provider configured.

export const PROVIDER_ENV = ['GENERATIVE_PROVIDER_URL', 'GENERATIVE_PROVIDER_TOKEN'];

export function providerStatus() {
  const url = process.env.GENERATIVE_PROVIDER_URL;
  return url
    ? { configured: true, url }
    : { configured: false, hint: 'Set GENERATIVE_PROVIDER_URL to an endpoint you control.' };
}

/**
 * @typedef {Object} GenerateRequest
 * @property {string} prompt
 * @property {'text'|'image'|'video'} mode
 * @property {string} [imagePath]
 * @property {number} [seconds]
 * @property {string} [aspect]
 *
 * @typedef {Object} GenerateResult
 * @property {string} filePath  local path to a finished video
 */

/**
 * Submit a generation request and return a local file path.
 * @param {GenerateRequest} req
 * @returns {Promise<GenerateResult>}
 */
export async function generateVideo(req) {
  const { configured, url } = providerStatus();
  if (!configured) {
    throw new Error(
      'No generative provider configured. Implement generateVideo() in lib/providers.mjs ' +
        'or set GENERATIVE_PROVIDER_URL.'
    );
  }

  // Generic contract: POST JSON, receive JSON with { url } or { b64 }.
  // Adapt this to your provider; keep the returned file local.
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(process.env.GENERATIVE_PROVIDER_TOKEN
        ? { authorization: `Bearer ${process.env.GENERATIVE_PROVIDER_TOKEN}` }
        : {}),
    },
    body: JSON.stringify(req),
  });
  if (!res.ok) throw new Error(`Provider error ${res.status}: ${await res.text()}`);

  const data = await res.json();
  if (!data.url && !data.b64) {
    throw new Error('Provider response must contain { url } or { b64 }');
  }

  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const out = path.join(os.tmpdir(), `provider-${Date.now()}.mp4`);

  if (data.b64) {
    await fs.writeFile(out, Buffer.from(data.b64, 'base64'));
  } else {
    const file = await fetch(data.url);
    if (!file.ok) throw new Error(`Could not download provider output: ${file.status}`);
    await fs.writeFile(out, Buffer.from(await file.arrayBuffer()));
  }
  return { filePath: out };
}
