"use client";

import { useEffect, useRef, useState } from "react";

/**
 * 懒加载视频：进入视口（含 300px 预载边距）才挂载 src，且一旦加载就保留
 * （避免反复重新下载，省 OSS 流量）；离开视口时自动暂停。
 * 用于历史卡片、资产网格等会同时存在多个视频的场景。
 */
export default function LazyVideo({
  src,
  className,
  controls = false,
  muted = false,
  playsInline = false,
  onClick,
  onError,
}: {
  src: string;
  className?: string;
  controls?: boolean;
  muted?: boolean;
  playsInline?: boolean;
  onClick?: (e: React.MouseEvent<HTMLVideoElement>) => void;
  onError?: () => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [inView, setInView] = useState(false);
  const [loaded, setLoaded] = useState(false); // 进入过视口即 latch，不再卸载 src

  useEffect(() => {
    const el = videoRef.current;
    if (!el) return;
    const ob = new IntersectionObserver(
      ([entry]) => {
        setInView(entry.isIntersecting);
        if (entry.isIntersecting) setLoaded(true);
      },
      { rootMargin: "300px" }
    );
    ob.observe(el);
    return () => ob.disconnect();
  }, []);

  // 离开视口时暂停，避免后台继续解码/播放
  useEffect(() => {
    if (!inView) videoRef.current?.pause();
  }, [inView]);

  return (
    <video
      ref={videoRef}
      src={loaded ? src : undefined}
      // 懒加载场景只需要首帧/元信息，不预载整段视频
      preload="metadata"
      controls={controls}
      muted={muted}
      playsInline={playsInline}
      onClick={onClick}
      onError={onError}
      className={className}
    />
  );
}
