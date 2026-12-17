import timeline from './productTour.json';

export const productTour = {
  source: '/marketing/trovan-product-tour.mp4',
  poster: '/marketing/trovan-product-tour-poster.webp',
  captions: '/marketing/trovan-product-tour.vtt',
  duration: timeline.frames / timeline.fps,
  frameDuration: 1 / timeline.fps,
  chapters: timeline.chapters.map(({ frame, title, description }) => ({
    start: frame / timeline.fps, title, description,
  })),
} as const;
