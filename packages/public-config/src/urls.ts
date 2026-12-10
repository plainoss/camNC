import { SIGNAL_URL } from './signal';

/** Canonical public URLs for camNC apps and distribution endpoints. */
export const kAppUrls = {
  main: 'https://www.camnc.app',
  cam: 'https://run.camnc.app',
  phoneCam: 'https://cam.camnc.app',
  phoneCamServe: 'https://cam.camnc.app/webrtc-custom',
  demos: 'https://demos.camnc.app',
  calibration: 'https://chessboard-camera-calibration.vercel.app/',
  desktopDownload: 'https://github.com/plainoss/camNC/releases/latest',
  github: 'https://github.com/plainoss/camNC',
  signalWs: SIGNAL_URL,
} as const;
