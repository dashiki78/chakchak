import { useEffect, useState, type ImgHTMLAttributes } from 'react';
import { assetUrl } from '../api/assets';

type Props = Omit<ImgHTMLAttributes<HTMLImageElement>, 'src'> & {
  assetId: string;
  onReady?: (img: HTMLImageElement) => void;
};

/** 권한 검증을 거친 짧은 URL로 이미지를 표시한다. 만료로 실패하면 한 번 새 URL을 받는다. */
export function AssetImage({ assetId, onReady, alt, ...rest }: Props) {
  const [src, setSrc] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [retried, setRetried] = useState(false);

  useEffect(() => {
    let alive = true;
    setFailed(false);
    assetUrl(assetId)
      .then((u) => alive && setSrc(u))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [assetId]);

  if (failed) return <div className="asset-missing">이미지를 불러오지 못했습니다</div>;
  if (!src) return <div className="asset-loading">불러오는 중…</div>;
  return (
    <img
      {...rest}
      alt={alt ?? ''}
      src={src}
      onLoad={(e) => onReady?.(e.currentTarget)}
      onError={() => {
        if (retried) return setFailed(true);
        setRetried(true);
        assetUrl(assetId, true)
          .then(setSrc)
          .catch(() => setFailed(true));
      }}
    />
  );
}
