import './mask.css';

// CSS visibility alone does not stop playback. Guard both existing and late media.
export function guardMedia(article: HTMLElement) {
  const saved = new Map<HTMLMediaElement, boolean>();

  function silence(media: HTMLMediaElement, playing = false) {
    if (!saved.has(media)) saved.set(media, media.muted);
    media.muted = true;
    if (playing || !media.paused) media.pause();
  }

  function onPlay(event: Event) {
    if (event.target instanceof HTMLMediaElement) {
      silence(event.target, true);
    }
  }

  function sync() {
    for (const [media, muted] of saved) {
      if (!article.contains(media)) {
        if (media.muted) media.muted = muted;
        saved.delete(media);
      }
    }
    article.querySelectorAll<HTMLMediaElement>('video, audio').forEach(media => silence(media));
  }

  article.addEventListener('play', onPlay, true);
  sync();
  return {
    sync,
    remove() {
      article.removeEventListener('play', onPlay, true);
      for (const [media, muted] of saved) if (media.muted) media.muted = muted;
      saved.clear();
    },
  };
}

export function mask(
  article: HTMLElement,
  author: string,
  reveal: () => void,
  compact = false,
  reasonText?: string,
) {
  const beforeHeight = compact ? 0 : article.getBoundingClientRect().height;
  const host = document.createElement('x-helper-cover');
  if (compact) host.setAttribute('compact', '');
  const shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = `
    :host {
      position: absolute; inset: 0; z-index: 2; display: flex; gap: 10px;
      justify-content: center; align-items: center; color: inherit;
      font: 12.5px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", system-ui, sans-serif;
    }
    span { opacity: .68; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    button { flex-shrink: 0; background: none; border: 1px solid color-mix(in srgb, currentColor 24%, transparent); border-radius: 7px; padding: 2px 10px;
      color: inherit; font: 500 12px/1.4 inherit; cursor: pointer; }
    button:hover { background: color-mix(in srgb, currentColor 8%, transparent); }
  `;
  const reason = document.createElement('span');
  reason.textContent = reasonText ?? ('本地名单已过滤 @' + author);
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = '展开这条';
  button.onclick = event => {
    event.stopPropagation();
    reveal();
    article.focus({ preventScroll: true });
  };
  for (const type of ['click', 'pointerdown', 'keydown', 'keyup']) {
    host.addEventListener(type, event => event.stopPropagation());
  }
  shadow.append(style, reason, button);
  const oldPosition = article.style.position;
  const positioned = getComputedStyle(article).position === 'static';
  if (positioned) article.style.position = 'relative';
  const hidden = new Map<HTMLElement, { opacity: string; inert: boolean }>();
  const media = guardMedia(article);

  function hasFocusInsideArticle(): boolean {
    const active = document.activeElement;
    return !!active && active !== document.body && active !== host && article.contains(active);
  }

  function sync() {
    const shouldMoveFocus = hasFocusInsideArticle();
    for (const child of article.children) {
      if (!(child instanceof HTMLElement) || child === host || hidden.has(child)) continue;
      hidden.set(child, { opacity: child.style.opacity, inert: child.inert });
      child.inert = true;
      child.style.opacity = '0';
    }
    media.sync();
    if (shouldMoveFocus && host.isConnected) {
      button.focus({ preventScroll: true });
    }
  }

  const focusWasInside = hasFocusInsideArticle();
  sync();
  article.append(host);
  if (focusWasInside) {
    button.focus({ preventScroll: true });
  }
  const afterHeight = compact ? 0 : article.getBoundingClientRect().height;
  const heightDriftPx = Math.abs(afterHeight - beforeHeight);

  return {
    host,
    heightDriftPx,
    sync,
    remove() {
      media.remove();
      host.remove();
      for (const [child, old] of hidden) {
        if (child.style.opacity === '0') child.style.opacity = old.opacity;
        if (child.inert) child.inert = old.inert;
      }
      if (positioned && article.style.position === 'relative') article.style.position = oldPosition;
    },
  };
}
