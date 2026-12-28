import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH?.trim() || 'ffmpeg';

/**
 * Converteix el GIF de Meteociel en un MP4 amb un fotograma per segon.
 *
 * El GIF de Meteociel reprodueix els 48 fotogrames en pocs segons, cosa que
 * fa molt difícil aturar-se en una hora concreta. El vídeo, en canvi, dura
 * 1 segon per fotograma: la barra de progrés de Telegram es converteix en
 * una línia de temps on cada segon és una hora de predicció.
 *
 * `speed` ha de ser el mateix que s'ha fet servir per generar el GIF:
 * el retard de cada fotograma és 100 / speed centèsimes de segon, així que
 * multiplicar els PTS per `speed` deixa exactament 1 segon per fotograma.
 */
export async function gifToTimelineVideo(
  gif,
  { width = 768, height = 768, speed = 5 } = {},
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'meteobot-video-'));

  try {
    const gifPath = path.join(dir, 'anim.gif');
    const mp4Path = path.join(dir, 'anim.mp4');

    await writeFile(gifPath, gif);

    await execFileAsync(
      FFMPEG,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'gif',
        '-i',
        gifPath,
        '-vf',
        `setpts=${speed}*PTS,scale=${width}:${height}:flags=lanczos`,
        '-g',
        '1',
        '-movflags',
        '+faststart',
        '-pix_fmt',
        'yuv420p',
        mp4Path,
      ],
      { timeout: 60_000 },
    );

    const buffer = await readFile(mp4Path);

    if (buffer.length < 1000) {
      throw new Error('El vídeo generat és massa petit');
    }

    return buffer;
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(
        'No tinc ffmpeg instal·lat; no puc generar el vídeo amb la línia de temps.',
      );
    }
    throw err;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
