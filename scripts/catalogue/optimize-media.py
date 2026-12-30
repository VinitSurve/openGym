#!/usr/bin/env python3
"""
Guarded full-corpus media optimizer for openGym catalogue/media/ (180x180 max).

Priority: visual quality first, compression second.
- MP4 clips: libx264 -preset veryslow -crf 18 -tune animation -fps_mode passthrough -movflags +faststart
  Accepted ONLY if:
    1) output size < original size
    2) full decode succeeds with zero errors
    3) width, height, nb_frames, duration, and per-frame PTS match original
    4) SSIM (All) >= 0.997
- WebP stills: cwebp -lossless -z 9
  Accepted ONLY if:
    1) output size < original size
    2) decoded RGBA pixel SHA-256 is bit-identical to original
"""
import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
MEDIA_DIR = os.path.join(ROOT, 'catalogue', 'media')
SSIM_RE = re.compile(r'All:([0-9.]+)')


def probe_mp4(path: str):
    out = subprocess.check_output([
        'ffprobe', '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'stream=width,height,nb_frames:format=duration:frame=pts_time',
        '-of', 'json', path,
    ])
    d = json.loads(out)
    s = d['streams'][0]
    pts = [float(f['pts_time']) for f in d.get('frames', []) if 'pts_time' in f]
    dur = float(d['format'].get('duration', 0.0))
    return int(s['width']), int(s['height']), int(s.get('nb_frames') or len(pts)), dur, pts


def process_clip(args):
    fn, src, tmp_dir = args
    orig_bytes = os.path.getsize(src)
    out_path = os.path.join(tmp_dir, fn)
    try:
        orig_w, orig_h, orig_frames, orig_dur, orig_pts = probe_mp4(src)
        if orig_w > 180 or orig_h > 180:
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'skipped', 'reason': 'exceeds-180'}

        subprocess.check_call([
            'ffmpeg', '-y', '-v', 'error', '-i', src,
            '-fps_mode', 'passthrough', '-c:v', 'libx264', '-preset', 'veryslow',
            '-crf', '18', '-tune', 'animation', '-pix_fmt', 'yuv420p',
            '-movflags', '+faststart', out_path,
        ])
        opt_bytes = os.path.getsize(out_path)
        if opt_bytes >= orig_bytes:
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': 'not_smaller'}

        # Verify full decode
        subprocess.check_call(['ffmpeg', '-v', 'error', '-i', out_path, '-f', 'null', '-'])

        opt_w, opt_h, opt_frames, opt_dur, opt_pts = probe_mp4(out_path)
        if (opt_w, opt_h, opt_frames) != (orig_w, orig_h, orig_frames):
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': 'dims_or_frames_mismatch'}
        if abs(opt_dur - orig_dur) > 0.005 or len(opt_pts) != len(orig_pts):
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': 'duration_mismatch'}
        if any(abs(a - b) > 0.005 for a, b in zip(opt_pts, orig_pts)):
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': 'pts_mismatch'}

        ssim_out = subprocess.check_output([
            'ffmpeg', '-i', out_path, '-i', src, '-lavfi', 'ssim', '-f', 'null', '-',
        ], stderr=subprocess.STDOUT).decode('utf-8', 'replace')
        m = SSIM_RE.search(ssim_out)
        ssim = float(m.group(1)) if m else 0.0
        if ssim < 0.997:
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'ssim': ssim, 'reason': 'ssim_below_0.997'}

        shutil.move(out_path, src)
        return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': opt_bytes, 'status': 'optimized', 'ssim': ssim}
    except Exception as e:
        return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': f'error:{type(e).__name__}'}
    finally:
        if os.path.exists(out_path):
            try:
                os.remove(out_path)
            except OSError:
                pass


def process_still(args):
    fn, src, tmp_dir = args
    orig_bytes = os.path.getsize(src)
    png_path = os.path.join(tmp_dir, fn + '.png')
    out_path = os.path.join(tmp_dir, fn)
    try:
        orig_raw = subprocess.check_output([
            'ffmpeg', '-v', 'error', '-i', src, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
        ])
        orig_sha = hashlib.sha256(orig_raw).hexdigest()

        subprocess.check_call(['ffmpeg', '-y', '-v', 'error', '-i', src, png_path])
        subprocess.check_call(['/opt/homebrew/bin/cwebp', '-quiet', '-lossless', '-z', '9', png_path, '-o', out_path])

        opt_bytes = os.path.getsize(out_path)
        if opt_bytes >= orig_bytes:
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': 'not_smaller'}

        opt_raw = subprocess.check_output([
            'ffmpeg', '-v', 'error', '-i', out_path, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-',
        ])
        opt_sha = hashlib.sha256(opt_raw).hexdigest()
        if opt_sha != orig_sha or len(opt_raw) != len(orig_raw):
            return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': 'pixel_mismatch'}

        shutil.move(out_path, src)
        return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': opt_bytes, 'status': 'optimized'}
    except Exception as e:
        return {'file': fn, 'orig_bytes': orig_bytes, 'opt_bytes': orig_bytes, 'status': 'kept_original', 'reason': f'error:{type(e).__name__}'}
    finally:
        for p in (png_path, out_path):
            if os.path.exists(p):
                try:
                    os.remove(p)
                except OSError:
                    pass


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--manifest', required=True, help='Output JSON manifest path')
    parser.add_argument('--workers', type=int, default=os.cpu_count() or 8)
    args = parser.parse_args()

    clip_dir = os.path.join(MEDIA_DIR, 'clip')
    still_dir = os.path.join(MEDIA_DIR, 'still')
    clip_files = sorted(f for f in os.listdir(clip_dir) if f.endswith('.mp4'))
    still_files = sorted(f for f in os.listdir(still_dir) if f.endswith('.webp'))

    with tempfile.TemporaryDirectory(prefix='og_opt_') as tmp_dir:
        tmp_clips = os.path.join(tmp_dir, 'clip')
        tmp_stills = os.path.join(tmp_dir, 'still')
        os.makedirs(tmp_clips, exist_ok=True)
        os.makedirs(tmp_stills, exist_ok=True)

        print(f'Optimizing {len(clip_files)} MP4 clips with {args.workers} workers...', flush=True)
        clip_results = []
        with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers) as ex:
            tasks = [(fn, os.path.join(clip_dir, fn), tmp_clips) for fn in clip_files]
            for i, res in enumerate(ex.map(process_clip, tasks, chunksize=16), 1):
                clip_results.append(res)
                if i % 1000 == 0 or i == len(clip_files):
                    opt_n = sum(1 for r in clip_results if r['status'] == 'optimized')
                    print(f'  clips: {i}/{len(clip_files)} ({opt_n} optimized)', flush=True)

        print(f'Optimizing {len(still_files)} WebP stills with {args.workers} workers...', flush=True)
        still_results = []
        with concurrent.futures.ProcessPoolExecutor(max_workers=args.workers) as ex:
            tasks = [(fn, os.path.join(still_dir, fn), tmp_stills) for fn in still_files]
            for i, res in enumerate(ex.map(process_still, tasks, chunksize=32), 1):
                still_results.append(res)
                if i % 1000 == 0 or i == len(still_files):
                    opt_n = sum(1 for r in still_results if r['status'] == 'optimized')
                    print(f'  stills: {i}/{len(still_files)} ({opt_n} optimized)', flush=True)

    c_orig = sum(r['orig_bytes'] for r in clip_results)
    c_opt = sum(r['opt_bytes'] for r in clip_results)
    s_orig = sum(r['orig_bytes'] for r in still_results)
    s_opt = sum(r['opt_bytes'] for r in still_results)
    ssims = [r['ssim'] for r in clip_results if r['status'] == 'optimized' and 'ssim' in r]

    summary = {
        'clips_total': len(clip_results),
        'clips_optimized': sum(1 for r in clip_results if r['status'] == 'optimized'),
        'clips_kept_original': sum(1 for r in clip_results if r['status'] != 'optimized'),
        'clips_orig_bytes': c_orig,
        'clips_opt_bytes': c_opt,
        'clips_saved_pct': round(100 * (c_orig - c_opt) / c_orig, 2) if c_orig else 0,
        'clips_min_ssim': min(ssims) if ssims else None,
        'clips_avg_ssim': round(sum(ssims) / len(ssims), 6) if ssims else None,
        'stills_total': len(still_results),
        'stills_optimized': sum(1 for r in still_results if r['status'] == 'optimized'),
        'stills_kept_original': sum(1 for r in still_results if r['status'] != 'optimized'),
        'stills_orig_bytes': s_orig,
        'stills_opt_bytes': s_opt,
        'stills_saved_pct': round(100 * (s_orig - s_opt) / s_orig, 2) if s_orig else 0,
        'total_orig_bytes': c_orig + s_orig,
        'total_opt_bytes': c_opt + s_opt,
        'total_saved_bytes': (c_orig + s_orig) - (c_opt + s_opt),
        'total_saved_pct': round(100 * ((c_orig + s_orig) - (c_opt + s_opt)) / (c_orig + s_orig), 2),
    }
    os.makedirs(os.path.dirname(os.path.abspath(args.manifest)), exist_ok=True)
    with open(args.manifest, 'w') as f:
        json.dump({'summary': summary, 'clips': clip_results, 'stills': still_results}, f)
    print('SUMMARY:', json.dumps(summary, indent=2), flush=True)


if __name__ == '__main__':
    main()
