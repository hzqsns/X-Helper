import type { SVGProps } from 'react';

type IconProps = SVGProps<SVGSVGElement> & { size?: number };

function BaseSvg({ size = 16, children, ...rest }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function BrandLogo({ size = 20 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flex: 'none' }}>
      <rect x="2" y="2" width="20" height="20" rx="6" fill="var(--xh-accent-fill)" />
      <path
        d="M6.75 8.25h10.5M8.75 12h6.5M10.5 15.75h3"
        stroke="var(--xh-accent-on-fill)"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

export function SearchIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.8-3.8" />
    </BaseSvg>
  );
}

export function ArrowLeftIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M19 12H5m6-6-6 6 6 6" />
    </BaseSvg>
  );
}

export function ShieldIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M12 3 19 6v5.5c0 4.6-3 7.9-7 9.5-4-1.6-7-4.9-7-9.5V6l7-3Z" />
      <path d="m9 12 2 2 4-4.2" />
    </BaseSvg>
  );
}

export function BookIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M6 4a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v17l-6-4-6 4V4Z" />
    </BaseSvg>
  );
}

export function ClockIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 1.8" />
    </BaseSvg>
  );
}

export function CalendarIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <rect x="3.5" y="4.5" width="17" height="16" rx="2.5" />
      <path d="M8 3v3m8-3v3M3.5 9.5h17" />
    </BaseSvg>
  );
}

export function ChartIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M4 19.5h16" />
      <path d="M7.5 16v-5M12 16V7.5M16.5 16v-3.5" />
    </BaseSvg>
  );
}

export function RefreshIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M20 11a8 8 0 0 0-14.5-4.6L4 8" />
      <path d="M4 4v4h4" />
      <path d="M4 13a8 8 0 0 0 14.5 4.6L20 16" />
      <path d="M20 20v-4h-4" />
    </BaseSvg>
  );
}

export function PinIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M9 4h6l-1 7 3 3H7l3-3-1-7ZM12 14v6" />
    </BaseSvg>
  );
}

export function CopyIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15V6a2 2 0 0 1 2-2h9" />
    </BaseSvg>
  );
}

export function CheckIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="m5 12.5 4.5 4.5L19 7.5" />
    </BaseSvg>
  );
}

export function LinkIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M10 13a5 5 0 0 0 7.1 0l2.8-2.8a5 5 0 0 0-7.1-7.1L11 4.8" />
      <path d="M14 11a5 5 0 0 0-7.1 0l-2.8 2.8a5 5 0 0 0 7.1 7.1L13 19.2" />
    </BaseSvg>
  );
}

export function CommandIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M18 3a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3 3 3 0 0 0 3-3 3 3 0 0 0-3-3H6a3 3 0 0 0-3 3 3 3 0 0 0 3 3 3 3 0 0 0 3-3V6a3 3 0 0 0-3-3 3 3 0 0 0-3 3 3 3 0 0 0 3 3h12a3 3 0 0 0 3-3 3 3 0 0 0-3-3Z" />
    </BaseSvg>
  );
}

export function ExternalIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M14 4h6v6M20 4l-9 9M10 6H6a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-4" />
    </BaseSvg>
  );
}

export function SettingIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.77 1.02 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </BaseSvg>
  );
}

export function SunIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <circle cx="12" cy="12" r="4.5" />
      <path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4m11.2-11.2L19 5" />
    </BaseSvg>
  );
}

export function MoonIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M20.8 14.5A9 9 0 1 1 10 3a9 9 0 0 0 10.8 11.5Z" />
    </BaseSvg>
  );
}

export function MinusIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M6 12h12" />
    </BaseSvg>
  );
}

export function CloseIcon(props: IconProps) {
  return (
    <BaseSvg {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </BaseSvg>
  );
}
