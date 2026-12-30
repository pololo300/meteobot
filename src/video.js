import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const ENCODE_TIMEOUT_MS = 60_000;

function runFfmpeg(args, frames) {
  // Es llegeix aquí i no en importar el mòdul, perquè el .env es carrega després.
  const ffmpeg = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpeg, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      timeout: ENCODE_TIMEOUT_MS,
    });
    let stderr = '';

    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    child.on('error', (err) => {
      reject(
        err.code === 'ENOENT'
          ? new Error('No tinc ffmpeg instal·lat; no puc generar el vídeo.')
          : err,
      );
    });
    child.on('close', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg ha fallat (${signal ?? code}): ${stderr.trim()}`));
    });

    // Si ffmpeg es tanca abans d'hora, l'error útil és el de 'close'.
    child.stdin.on('error', () => {});
    child.stdin.end(Buffer.concat(frames));
  });
}

/**
 * Munta un MP4 amb una llista de fotogrames, tots amb la mateixa durada.
 *
 * Cada fotograma és un fotograma clau (`-g 1`), així la barra de progrés de
 * Telegram funciona com una línia de temps i es pot aturar a qualsevol punt.
 * La pista d'àudio muda evita que Telegram tracti els vídeos curts sense so
 * com si fossin GIF, que no tenen barra de progrés.
 *
 * `frames` són PNG o, amb `raw: true`, píxels RGBA de `width` x `height`.
 */
export async function framesToVideo(
  frames,
  { width, height, fps, raw = false },
) {
  if (frames.length === 0) {
    throw new Error('No hi ha cap fotograma per fer el vídeo');
  }

  const dir = await mkdtemp(path.join(tmpdir(), 'meteobot-video-'));

  try {
    const mp4Path = path.join(dir, 'anim.mp4');
    const input = raw
      ? ['-f', 'rawvideo', '-pix_fmt', 'rgba', '-video_size', `${width}x${height}`]
      : ['-f', 'image2pipe', '-c:v', 'png'];

    await runFfmpeg(
      [
        '-y', '-hide_banner', '-loglevel', 'error',
        ...input, '-framerate', String(fps), '-i', 'pipe:0',
        '-f', 'lavfi', '-i', 'anullsrc=channel_layout=mono:sample_rate=44100',
        '-map', '0:v', '-map', '1:a',
        '-vf', `scale=${width}:${height}:flags=lanczos`,
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26',
        '-g', '1', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '16k',
        '-t', String(frames.length / fps),
        '-movflags', '+faststart',
        mp4Path,
      ],
      frames,
    );

    return await readFile(mp4Path);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
