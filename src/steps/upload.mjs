import http from 'node:http';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { google } from 'googleapis';
import { readJson, writeJson, requireEnv, log, exists } from '../lib/util.mjs';

const SCOPES = [
  'https://www.googleapis.com/auth/youtube.upload',
  'https://www.googleapis.com/auth/youtube.force-ssl',
];
const PORT = 53682;

function oauthClient() {
  const hint = 'Create an OAuth client (type: Desktop app) in Google Cloud with the YouTube Data API v3 enabled.';
  return new google.auth.OAuth2(
    requireEnv('YT_CLIENT_ID', hint),
    requireEnv('YT_CLIENT_SECRET', hint),
    `http://127.0.0.1:${PORT}`,
  );
}

/** One-time sign-in on your own computer. Prints the refresh token to store as a secret. */
export async function authorise() {
  const client = oauthClient();
  const url = client.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES });
  console.log(`Open this address in your browser and sign in with the channel's Google account:\n\n${url}\n`);
  const code = await new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, `http://127.0.0.1:${PORT}`);
      const c = u.searchParams.get('code');
      res.end(c ? 'Signed in. You can close this tab.' : 'No code received.');
      server.close();
      c ? resolve(c) : reject(new Error(u.searchParams.get('error') || 'no code'));
    });
    server.listen(PORT, '127.0.0.1');
  });
  const { tokens } = await client.getToken(code);
  console.log('\nSave this as YT_REFRESH_TOKEN (for example in .env or a GitHub secret):\n');
  console.log(tokens.refresh_token);
}

/**
 * Upload as private (optionally scheduled), then set the thumbnail (and optionally a caption track).
 * Refuses unless the video was approved and --confirm was given.
 */
export async function uploadVideo({ dir, config, publishAt, confirm, syntheticMedia = false, uploadCaptions = false }) {
  const meta = await readJson(path.join(dir, 'metadata.json'));
  const script = await readJson(path.join(dir, 'script.json'));
  const status = exists(path.join(dir, 'status.json')) ? await readJson(path.join(dir, 'status.json')) : {};
  if (config.review.video && !status.videoApproved) throw new Error('Watch video.mp4 first, then run: approve <slug> <lang> video');
  if (status.youtubeId) throw new Error(`Already uploaded as ${status.youtubeId}`);
  if (!confirm) {
    console.log(`Ready to upload "${meta.title}" as ${publishAt ? `private, going public at ${publishAt}` : 'private'}. Re-run with --confirm to upload.`);
    return null;
  }
  const auth = oauthClient();
  auth.setCredentials({ refresh_token: requireEnv('YT_REFRESH_TOKEN', 'Run: node src/cli.mjs auth') });
  const youtube = google.youtube({ version: 'v3', auth });

  const res = await youtube.videos.insert({
    part: ['snippet', 'status'],
    requestBody: {
      snippet: {
        title: meta.title,
        description: meta.description,
        tags: meta.tags,
        categoryId: config.youtube.categoryId,
        defaultLanguage: script.language,
        defaultAudioLanguage: script.language,
      },
      status: {
        privacyStatus: 'private',
        ...(publishAt ? { publishAt } : {}),
        selfDeclaredMadeForKids: false,
        // Set true only for realistic AI imagery of real people, places or events.
        containsSyntheticMedia: syntheticMedia,
      },
    },
    media: { body: createReadStream(path.join(dir, 'video.mp4')) },
  });
  const id = res.data.id;
  log(`uploaded: https://youtu.be/${id} (private)`);

  await youtube.thumbnails.set({ videoId: id, media: { body: createReadStream(path.join(dir, 'thumbnail.jpg')) } });
  // Captions are already burned into the picture; uploading them too is optional.
  if (uploadCaptions) await youtube.captions.insert({
    part: ['snippet'],
    requestBody: { snippet: { videoId: id, language: script.language, name: script.language === 'hi' ? 'हिन्दी' : 'English' } },
    media: { body: createReadStream(path.join(dir, 'captions.srt')) },
  });
  await writeJson(path.join(dir, 'status.json'), { ...status, youtubeId: id, uploadedAt: new Date().toISOString(), publishAt: publishAt ?? null });
  log(uploadCaptions ? 'thumbnail and caption track set' : 'thumbnail set');
  return id;
}
