export const trovanColors = {
  copper: {
    50: '#FBF2EC',
    100: '#F3DED0',
    200: '#E8C19F',
    300: '#D28A4D',
    400: '#C77C41',
    500: '#B87333',
    600: '#A35E2C',
    700: '#8A4A24',
    800: '#713A1C',
    900: '#4F2814',
  },
  black: {
    50: '#F6F8FB',
    100: '#E3E8EF',
    300: '#9AA8B6',
    500: '#617083',
    700: '#132332',
    800: '#111C2D',
    900: '#08111E',
    950: '#0B1324',
  },
  stone: {
    0: '#FFFFFF',
    25: '#FBFCFE',
    50: '#F6F8FB',
    75: '#EEF2F6',
    100: '#E3E8EF',
    200: '#D6DEE9',
    300: '#B8C3D1',
    400: '#8EA0B2',
    500: '#617083',
    600: '#46566A',
    700: '#33475D',
    800: '#243447',
    900: '#0C1729',
  },
  semantic: {
    success: '#16A34A',
    blue: '#2E90FA',
    purple: '#855CF8',
    amber: '#F59E0B',
    warning: '#F59E0B',
    danger: '#EF4444',
    red: '#EF4444',
    info: '#2E90FA',
    teal: '#20C5A3',
  },
  utility: {
    border: '#E7E0D8',
    borderStrong: '#D7CEC2',
    surfaceTint: '#FBFAF7',
    selectedTint: 'rgba(184, 115, 51, 0.16)',
    focusRing: 'rgba(184, 115, 51, 0.24)',
    shell: '#0B1324',
    shellElevated: '#08111E',
    shellLine: 'rgba(255, 255, 255, 0.11)',
    topbar: 'rgba(11, 19, 36, 0.94)',
    panel: '#101A2A',
    panelMuted: '#111F31',
    panelInverse: '#0B1324',
    mapCanvas: '#F7F7F2',
  },
  brand: {
    navy950: '#0B1324',
    navy900: '#08111E',
    navy850: '#111C2D',
    navy800: '#111F31',
  },
  light: {
    appBg: '#F7F7F2',
    surface: '#FFFFFF',
    surfaceAlt: '#FBFAF7',
    border: '#E7E0D8',
    borderStrong: '#D7CEC2',
    text: '#0B1324',
    muted: '#5E6876',
    sidebar: '#0B1324',
  },
  dark: {
    appBg: '#08111E',
    surface: '#101A2A',
    surfaceAlt: '#111F31',
    panel: '#0D1828',
    border: '#273449',
    borderStrong: '#3A4A61',
    text: '#FFFFFF',
    muted: '#9CA8BA',
    sidebar: '#0B1324',
  },
} as const;

export const trovanTopoTokens = {
  line: 'rgba(184, 115, 51, 0.16)',
  lineSoft: 'rgba(11, 19, 36, 0.07)',
  glow: 'rgba(184, 115, 51, 0.2)',
  grid: 'rgba(11, 19, 36, 0.052)',
} as const;

export const trovanGradients = {
  copper: 'linear-gradient(135deg, #D28A4D 0%, #B87333 48%, #8A4A24 100%)',
} as const;

export const trovanBrandAssets = {
  // Exact A2 half-script crop selected in the fleet desk study; original public lockups remain independent.
  halfScript: '/brand/assets/trovan-half-script.png',
  logoHorizontal: '/brand/assets/trovan-logo-horizontal.svg',
  logoStacked: '/brand/assets/trovan-logo-stacked.svg',
  logoIcon: '/brand/assets/trovan-logo-icon.svg',
  appIcon: '/brand/assets/trovan-app-icon.svg',
  wordmarkWhite: '/brand/assets/trovan-wordmark-white.svg',
  wordmarkCharcoal: '/brand/assets/trovan-wordmark-charcoal.svg',
  primaryLockupCrop: '/brand/assets/trovan-primary-lockup-crop.png',
  standaloneIconCrop: '/brand/assets/trovan-standalone-icon-crop.png',
  wordmarkCrop: '/brand/assets/trovan-wordmark-crop.png',
} as const;

export const trovanTypography = {
  uiFontFamily: [
    'Inter',
    '"Instrument Sans"',
    '"Avenir Next"',
    '"Segoe UI"',
    'system-ui',
    '-apple-system',
    'sans-serif',
  ].join(','),
  brandFontFamily: [
    '"Instrument Sans"',
    '"Avenir Next"',
    '"Segoe UI"',
    'system-ui',
    '-apple-system',
    'sans-serif',
  ].join(','),
} as const;

export const trovanMapTokens = {
  tileUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
  labelTileUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
  attribution: 'Tiles &copy; Esri, Maxar, Earthstar Geographics, and the GIS User Community',
  streetTileUrl: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
  streetOverlayTileUrl: 'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}',
  streetAttribution: 'Tiles &copy; Esri &mdash; Source: Esri, HERE, Garmin, FAO, NOAA, USGS, EPA, NPS',
  leafyLightImage: '/prototype-assets/map-light-leafy.png',
  leafyDarkImage: '/prototype-assets/map-dark-leafy.png',
  routingLightImage: '/prototype-assets/map-routing-light-leafy.png',
  routingDarkImage: '/prototype-assets/map-routing-dark-leafy.png',
  routePalette: [
    '#B87333',
    '#2E90FA',
    '#16A34A',
    '#855CF8',
    '#F59E0B',
    '#20C5A3',
  ],
} as const;

export const trovanLayout = {
  sidebarWidth: 224,
  headerHeight: 64,
  pageMaxWidth: 1760,
  pagePaddingX: 20,
  pagePaddingY: 18,
  panelRadius: 12,
  innerRadius: 8,
  controlRadius: 8,
  gridGap: 16,
  compactGap: 10,
} as const;

export const trovanShadows = {
  soft: '0 1px 2px rgba(11, 19, 36, 0.05), 0 8px 24px rgba(11, 19, 36, 0.055)',
  hover: '0 2px 5px rgba(11, 19, 36, 0.07), 0 14px 34px rgba(11, 19, 36, 0.1)',
  focus: '0 0 0 3px rgba(184, 115, 51, 0.24)',
} as const;
