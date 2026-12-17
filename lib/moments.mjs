import fs from "node:fs";
import path from "node:path";
// the host reloads this file with ?v=<commit>: its modules come with the same mark
const v = new URL(import.meta.url).search;
const { run, tail } = await import(`./util.mjs${v}`);
const { probe, TONEMAP } = await import(`./media.mjs${v}`);

/**
 * Raw footage indexed for an edit by the instance's decision model (ctx.decide): each video cut
 * into windows, every window asked the same questions. The clips of a call are paid for once and
 * the questions cost nothing, so a call carries PER_CALL windows with all their questions.
 */
const PER_CALL = 15;
/** Calls at once. */
const PARALLEL = 4;
/** Footage one call of the tool takes at most: about $0.5 of the model's time, and a long ffmpeg pass. */
export const MAX_HOURS = 10;

const round = (n) => Math.round(n * 100) / 100;

/** What every window is asked unless the agent brings its own questions: what an editor looks for. */
export function defaultQuestions(about) {
  return {
    shot: {
      type: "choice",
      instructions: "the framing",
      criteria: {
        wide: "wide: the whole scene or full figures",
        medium: "medium: people from the waist up",
        close: "close-up: a face, hands or an object fills the frame",
        screen: "a screen recording, slides or text on a plain background",
        none: "nothing to use: black, a flash, a transition",
      },
    },
    speech: { type: "noul", instructions: "someone speaks — on camera or as a voiceover" },
    laughter: { type: "noul", instructions: "someone laughs or smiles broadly" },
    motion: { type: "score", instructions: "how much moves — people or the camera", criteria: ["still", "some movement", "dynamic: fast movement or a moving camera"] },
    picture: { type: "score", instructions: "the picture: light, focus, steadiness", criteria: ["poor: dark, blurred, shaky or blown out", "fine", "clean: well lit, sharp, steady"] },
    usable: { type: "score", instructions: "would an editor put this in a cut", criteria: ["no", "maybe", "yes: a strong shot"] },
    ...(about ? { about: { type: "noul", instructions: `it shows or talks about: ${about}` } } : {}),
  };
}

/**
 * A video as windows of `seconds`: one ffmpeg pass to a light copy — 2 frames a second, 360p,
 * mono sound — cut at keyframes forced at every window's start, so each window is its own small
 * mp4 the model watches. HDR is mapped to SDR, or the model sees a grey, flat picture. About as
 * fast as decoding the source: 1080p60 at ~7× real time on 4 cores (measured 2026-12-17).
 */
export async function windowsOf(abs, dir, seconds) {
  const info = await probe(abs);
  if (!info.video) throw new Error(`${path.basename(abs)}: no picture in it`);
  fs.mkdirSync(dir, { recursive: true });
  // frames dropped first: scaling (and tone mapping) every frame of 60 fps footage took twice as long as decoding it
  const hdr = info.video.hdr ? `${TONEMAP},` : "";
  const r = await run(
    "ffmpeg",
    [
      "-y", "-v", "error", "-i", abs,
      "-vf", `fps=2,${hdr}scale=-2:360`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "34", "-pix_fmt", "yuv420p",
      "-force_key_frames", `expr:gte(t,n_forced*${seconds})`,
      ...(info.audio ? ["-c:a", "aac", "-ac", "1", "-b:a", "32k"] : ["-an"]),
      "-f", "segment", "-segment_time", String(seconds), "-reset_timestamps", "1",
      path.join(dir, "w%05d.mp4"),
    ],
    { timeoutMs: 6 * 3_600_000 },
  );
  if (r.code !== 0) throw new Error(`cutting ${path.basename(abs)} failed: ${tail(r.err, 8)}`);
  const files = fs.readdirSync(dir).filter((f) => /^w\d{5}\.mp4$/.test(f)).sort();
  return {
    duration: info.duration,
    windows: files.map((f, i) => ({ file: path.join(dir, f), start: i * seconds, end: round(Math.min((i + 1) * seconds, info.duration)) })),
  };
}

/**
 * Every window against the questions: each window is «File N» of its call, each question asked of
 * each window (`f3_shot`). A call that brings nothing back is tried once more; a window still
 * without answers — the model would not judge it (its filters) or did not answer — is counted.
 * Throws when the decisions layer is off.
 */
export async function judge(ctx, call, windows, questions) {
  const rows = new Array(windows.length).fill(null);
  const batches = [];
  for (let i = 0; i < windows.length; i += PER_CALL) batches.push(windows.slice(i, i + PER_CALL).map((w, k) => ({ w, at: i + k })));
  let next = 0;
  let unjudged = 0;
  const worker = async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      const state = [
        "Clips of raw footage for a video edit, each judged on its own.",
        ...batch.flatMap(({ w }, k) => [`File ${k + 1}:`, { type: "video_url", video_url: { url: `data:video/mp4;base64,${fs.readFileSync(w.file).toString("base64")}` } }]),
      ];
      const asked = {};
      batch.forEach((_, k) => {
        for (const [name, q] of Object.entries(questions)) asked[`f${k + 1}_${name}`] = { ...q, instructions: `File ${k + 1}: ${q.instructions}` };
      });
      let answers = null;
      for (let attempt = 0; attempt < 2 && !answers; attempt++)
        answers = await ctx.decide({ workspace: call.workspace, agent: call.agent, purpose: "video-index", state, questions: asked, timeoutMs: 90_000 });
      batch.forEach(({ at }, k) => {
        const row = {};
        for (const name of Object.keys(questions)) {
          const a = answers?.[`f${k + 1}_${name}`];
          if (a?.type === "noul") row[name] = round(a.noul);
          else if (a?.type === "choice") {
            row[name] = a.choice;
            row[`${name}_p`] = round(a.confidence);
          } else if (a?.type === "score") row[name] = round(a.score);
        }
        if (!Object.keys(row).length) unjudged += 1;
        rows[at] = row;
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, worker));
  return { rows, unjudged };
}

/** What the index holds, in a few lines — the default questions only: framing counts and the strongest windows. */
export function summarize(videos) {
  const shots = {};
  const strong = [];
  for (const v of videos)
    for (const w of v.windows) {
      if (w.shot) shots[w.shot] = (shots[w.shot] ?? 0) + 1;
      if (typeof w.usable === "number" && w.usable >= 1.5) strong.push({ at: `${v.file} @ ${clock(w.start)}–${clock(w.end)}`, usable: w.usable });
    }
  strong.sort((a, b) => b.usable - a.usable);
  return { shots, strong: strong.length, best: strong.slice(0, 10).map((s) => s.at) };
}

const clock = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
