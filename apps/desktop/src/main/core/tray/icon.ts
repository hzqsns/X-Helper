import { nativeImage } from 'electron';

export function buildTrayIcon() {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">
    <rect x="1" y="1" width="14" height="14" rx="4" fill="black"/>
    <path d="M4 5h8M5.4 8h5.2M6.8 11h2.4" stroke="white" stroke-width="1.5" stroke-linecap="round"/>
  </svg>`;
  const img = nativeImage.createFromDataURL(
    `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`,
  );
  img.setTemplateImage(true);
  return img;
}

