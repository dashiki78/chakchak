import { useEffect, useRef, useState } from 'react';
import type { VideoSource } from '@chakchak/contracts';
import { assetUrl } from '../api/assets';

export interface VideoPlayerProps {
  source: VideoSource;
  startSec: number;
  endSec: number | null;
  /** 복원할 재생 지점 (서버에 저장된 값). startSec보다 작으면 startSec부터 */
  initialPositionSec?: number;
  /** 주기적·일시정지·끝 도달 시 호출. reachedEnd는 지정 끝(또는 영상 끝)에 닿았는지 */
  onProgress?: (positionSec: number, reachedEnd: boolean) => void;
  /** 소스를 불러오지 못했을 때 (02 §3: 완료로 표시하지 않는다) */
  onError?: (message: string) => void;
  /** 편집기 미리보기 등에서 진행 보고 없이 쓸 때 */
  compact?: boolean;
}

const REPORT_EVERY_MS = 5000;

/**
 * 업로드 영상(HTML5 video) 또는 YouTube(iframe API) 재생기. 지정 시작/끝 구간만 재생하고,
 * 재생 위치를 주기적으로 알린다. 새로고침 시 initialPositionSec에서 이어 본다.
 */
export function VideoPlayer(props: VideoPlayerProps) {
  if (props.source.type === 'YOUTUBE')
    return <YouTubePlayer {...props} videoId={props.source.videoId} />;
  return <AssetPlayer {...props} assetId={props.source.assetId} />;
}

function AssetPlayer({
  assetId,
  startSec,
  endSec,
  initialPositionSec,
  onProgress,
  onError,
  compact,
}: VideoPlayerProps & { assetId: string }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const lastReport = useRef(0);
  const retried = useRef(false);
  const seeked = useRef(false);

  useEffect(() => {
    let alive = true;
    assetUrl(assetId)
      .then((u) => alive && setSrc(u))
      .catch(() => {
        if (!alive) return;
        setFailed('영상 주소를 받지 못했습니다.');
        onError?.('영상 주소를 받지 못했습니다.');
      });
    return () => {
      alive = false;
    };
  }, [assetId]);

  const report = (force = false) => {
    const v = ref.current;
    if (!v || !onProgress) return;
    const now = Date.now();
    const atEnd = (endSec !== null && v.currentTime >= endSec - 0.25) || v.ended;
    if (!force && !atEnd && now - lastReport.current < REPORT_EVERY_MS) return;
    lastReport.current = now;
    onProgress(Math.floor(v.currentTime), atEnd);
  };

  if (failed) return <div className="video-failed">{failed}</div>;
  if (!src) return <div className="asset-loading">영상 불러오는 중…</div>;
  return (
    <video
      ref={ref}
      className={`video-el ${compact ? 'compact' : ''}`}
      src={src}
      controls
      playsInline
      preload="metadata"
      onLoadedMetadata={(e) => {
        if (seeked.current) return;
        seeked.current = true;
        const v = e.currentTarget;
        const from = Math.max(startSec, initialPositionSec ?? 0);
        // 끝 지점을 이미 지났으면 시작 지점으로
        v.currentTime = endSec !== null && from >= endSec ? startSec : from;
      }}
      onTimeUpdate={(e) => {
        const v = e.currentTarget;
        if (endSec !== null && v.currentTime >= endSec) {
          v.pause();
          if (v.currentTime > endSec) v.currentTime = endSec;
          report(true);
          return;
        }
        if (v.currentTime < startSec - 0.5) v.currentTime = startSec;
        report();
      }}
      onPause={() => report(true)}
      onEnded={() => report(true)}
      onError={() => {
        if (!retried.current) {
          retried.current = true;
          assetUrl(assetId, true)
            .then(setSrc)
            .catch(() => {
              setFailed('영상을 재생할 수 없습니다.');
              onError?.('영상을 재생할 수 없습니다.');
            });
          return;
        }
        setFailed('영상을 재생할 수 없습니다.');
        onError?.('영상을 재생할 수 없습니다.');
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// YouTube iframe API. 네트워크가 필요하므로 자동 테스트에서는 검증하지 않는다 (브라우저 수동 확인 대상).
// ---------------------------------------------------------------------------

interface YTPlayer {
  getCurrentTime(): number;
  seekTo(sec: number, allowSeekAhead: boolean): void;
  pauseVideo(): void;
  destroy(): void;
}
interface YTNamespace {
  Player: new (
    el: HTMLElement,
    opts: {
      videoId: string;
      playerVars?: Record<string, number | string>;
      events?: {
        onReady?: (e: { target: YTPlayer }) => void;
        onStateChange?: (e: { data: number; target: YTPlayer }) => void;
        onError?: (e: { data: number }) => void;
      };
    },
  ) => YTPlayer;
  PlayerState: { ENDED: number; PLAYING: number; PAUSED: number };
}
declare global {
  interface Window {
    YT?: YTNamespace;
    onYouTubeIframeAPIReady?: () => void;
  }
}

let ytLoading: Promise<YTNamespace> | null = null;
function loadYouTubeApi(): Promise<YTNamespace> {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (ytLoading) return ytLoading;
  ytLoading = new Promise((resolve, reject) => {
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => {
      prev?.();
      if (window.YT) resolve(window.YT);
      else reject(new Error('YouTube API 초기화 실패'));
    };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.async = true;
    s.onerror = () => {
      ytLoading = null;
      reject(new Error('YouTube 재생기를 불러오지 못했습니다. 인터넷 연결을 확인하세요.'));
    };
    document.head.appendChild(s);
    window.setTimeout(() => reject(new Error('YouTube 재생기 응답이 없습니다.')), 15_000);
  });
  return ytLoading;
}

function YouTubePlayer({
  videoId,
  startSec,
  endSec,
  initialPositionSec,
  onProgress,
  onError,
  compact,
}: VideoPlayerProps & { videoId: string }) {
  const host = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const cb = useRef({ onProgress, onError });
  cb.current = { onProgress, onError };

  useEffect(() => {
    let player: YTPlayer | null = null;
    let timer: number | null = null;
    let disposed = false;
    const from = Math.max(startSec, initialPositionSec ?? 0);
    loadYouTubeApi()
      .then((YT) => {
        if (disposed || !host.current) return;
        player = new YT.Player(host.current, {
          videoId,
          playerVars: {
            start: endSec !== null && from >= endSec ? startSec : from,
            ...(endSec !== null ? { end: endSec } : {}),
            rel: 0,
            modestbranding: 1,
            playsinline: 1,
          },
          events: {
            onStateChange: (e) => {
              const t = Math.floor(e.target.getCurrentTime());
              if (e.data === YT.PlayerState.ENDED) cb.current.onProgress?.(t, true);
              else if (e.data === YT.PlayerState.PAUSED) cb.current.onProgress?.(t, false);
              else if (e.data === YT.PlayerState.PLAYING && timer === null) {
                timer = window.setInterval(() => {
                  if (!player) return;
                  const now = Math.floor(player.getCurrentTime());
                  const atEnd = endSec !== null && now >= endSec;
                  cb.current.onProgress?.(now, atEnd);
                }, REPORT_EVERY_MS);
              }
            },
            onError: (e) => {
              const msg = `YouTube 영상을 재생할 수 없습니다 (코드 ${e.data}).`;
              setFailed(msg);
              cb.current.onError?.(msg);
            },
          },
        });
      })
      .catch((e: Error) => {
        if (disposed) return;
        setFailed(e.message);
        cb.current.onError?.(e.message);
      });
    return () => {
      disposed = true;
      if (timer !== null) window.clearInterval(timer);
      player?.destroy();
    };
    // 소스가 바뀔 때만 다시 만든다
  }, [videoId, startSec, endSec]);

  if (failed) return <div className="video-failed">{failed}</div>;
  return (
    <div className={`video-yt ${compact ? 'compact' : ''}`}>
      <div ref={host} />
    </div>
  );
}
