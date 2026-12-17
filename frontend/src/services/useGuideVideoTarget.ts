import { useEffect, type RefObject } from 'react';
import type { TrainingModule } from '@shared/contracts';
import { useLocation } from '../router';

/** Open the corresponding lesson at the written procedure, without autoplay. */
export function useGuideVideoTarget(ref: RefObject<HTMLVideoElement | null>, lesson: TrainingModule) {
  const location = useLocation();
  useEffect(() => {
    if (location.hash !== '#training-video') return;
    const video = ref.current;
    if (!video) return;
    const procedure = new URLSearchParams(location.search).get('procedure');
    const chapter = lesson.videoChapters.find(item => procedure && item.procedureIds.includes(procedure));
    video.scrollIntoView({ block: 'center' });
    if (!chapter) return;
    const seek = () => { video.currentTime = chapter.startSeconds; };
    if (video.readyState >= 1) seek();
    else video.addEventListener('loadedmetadata', seek, { once: true });
    return () => video.removeEventListener('loadedmetadata', seek);
  }, [location, lesson, ref]);
}
