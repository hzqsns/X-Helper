import { guardMedia, mask } from './mask';
import { cellSelector } from './post';

type Mode = 'hidden' | 'compact' | 'mask';

function hideCell(cell: HTMLElement, article: HTMLElement, recheck: () => void) {
  const display = cell.style.getPropertyValue('display');
  const priority = cell.style.getPropertyPriority('display');
  const media = guardMedia(article);
  cell.style.setProperty('display', 'none', 'important');
  // A virtual list can replace the entire inline style when updating its offsets.
  // Observe only collapsed cells and ignore transform-only mutations.
  const styleObserver = new MutationObserver(() => {
    if (cell.style.display !== 'none') recheck();
  });
  styleObserver.observe(cell, { attributes: true, attributeFilter: ['style'] });
  return {
    host: null,
    heightDriftPx: 0,
    sync: media.sync,
    remove() {
      styleObserver.disconnect();
      media.remove();
      if (cell.style.display === 'none' && cell.style.getPropertyPriority('display') === 'important') {
        if (display) cell.style.setProperty('display', display, priority);
        else cell.style.removeProperty('display');
      }
    },
  };
}

function exclusive(cell: HTMLElement, article: HTMLElement) {
  const posts = [...cell.querySelectorAll('article')]
    .filter(el => !el.parentElement?.closest('article, [data-testid="quoteTweet"]'));
  return posts.length === 1 && posts[0] === article;
}

function parseVirtualTranslateY(cell: HTMLElement): number | null {
  const transform = cell.style.transform;
  if (!transform) return null;
  const match = /translate(?:3d|Y)\(\s*(?:[^,]+,\s*)?(-?\d+(?:\.\d+)?)px/i.exec(transform);
  return match?.[1] !== undefined ? Number(match[1]) : null;
}

function isVirtualizedCell(el: Element): el is HTMLElement {
  return el instanceof HTMLElement && el.matches(cellSelector) && getComputedStyle(el).position === 'absolute';
}

interface View {
  cell: HTMLElement | null;
  key: string;
  mode: Mode;
  effect: ReturnType<typeof mask> | ReturnType<typeof hideCell>;
  fallback?: 'compact' | 'mask';
}

// The domain supplies the verdict. Only this module owns DOM changes, including
// the case where X reuses the same cell but replaces the entire article.
export function createPresentation(column: Element, baseline: boolean, update: (article: HTMLElement) => void) {
  const views = new Map<HTMLElement, View>();
  const pending = new Set<View>();
  let warming = new Set<View>();
  let settling = new Set<View>();
  let frame: number | undefined;

  function clear(article: HTMLElement) {
    const view = views.get(article);
    if (!view) return;
    pending.delete(view);
    warming.delete(view);
    settling.delete(view);
    view.effect.remove();
    views.delete(article);
  }

  function reset() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    for (const article of views.keys()) clear(article);
  }

  function releaseMoved() {
    for (const [article, view] of views) {
      if (!column.contains(article) || view.cell !== article.closest(cellSelector)) clear(article);
    }
  }

  // Wait across two full layout/ResizeObserver frames after mutation so X's
  // virtualizer finishes recomputing `translateY` before probing residual gaps.
  function advanceFrame() {
    const due = settling;
    settling = warming;
    warming = new Set(pending);
    pending.clear();
    frame = warming.size || settling.size ? window.requestAnimationFrame(advanceFrame) : undefined;
    if (due.size) checkGaps(due);
  }

  // Only inspect absolute-positioned virtualized containers, sorted by visual
  // `translateY` order rather than recycled DOM sibling order, and skip `compact`
  // rows unless they were already downgraded from `hidden` due to a prior gap.
  function checkGaps(due: Set<View>) {
    const rowsByParent = new Map<Element, Map<HTMLElement, HTMLElement[]>>();
    for (const [article, view] of views) {
      if (!view.cell || !view.cell.parentElement) continue;
      if (view.mode === 'mask' || warming.has(view) || settling.has(view)) continue;
      if (view.mode === 'compact' && view.fallback !== 'compact') continue;
      if (!isVirtualizedCell(view.cell)) continue;
      let byCell = rowsByParent.get(view.cell.parentElement);
      if (!byCell) {
        byCell = new Map();
        rowsByParent.set(view.cell.parentElement, byCell);
      }
      const group = byCell.get(view.cell) ?? [];
      group.push(article);
      byCell.set(view.cell, group);
    }

    const retry: HTMLElement[] = [];

    for (const [parent, rows] of rowsByParent) {
      const orderedCells = [...parent.children]
        .filter(isVirtualizedCell)
        .map((cell, domIndex) => ({ cell, domIndex, y: parseVirtualTranslateY(cell) }))
        .sort((a, b) => {
          if (a.y !== null && b.y !== null && a.y !== b.y) return a.y - b.y;
          return a.domIndex - b.domIndex;
        })
        .map(item => item.cell);

      const isHiddenCell = (cell: HTMLElement | undefined) => {
        const first = cell ? rows.get(cell)?.[0] : undefined;
        return !!first && views.get(first)?.mode === 'hidden';
      };

      // Skip unmounted/empty 0px native spacer cells (e.g. collapsed ad slots)
      // when locating the nearest visible neighbor above or below.
      const findVisibleNeighbor = (startIdx: number, step: -1 | 1): HTMLElement | null => {
        for (let idx = startIdx; idx >= 0 && idx < orderedCells.length; idx += step) {
          const candidate = orderedCells[idx]!;
          if (isHiddenCell(candidate)) continue;
          if (candidate.getBoundingClientRect().height > 0) return candidate;
        }
        return null;
      };

      for (let i = 0; i < orderedCells.length; i++) {
        const cell = orderedCells[i]!;
        const articles = rows.get(cell);
        if (!articles) continue;
        if (isHiddenCell(cell)) {
          if (i > 0 && isHiddenCell(orderedCells[i - 1])) continue;
          const left = findVisibleNeighbor(i - 1, -1);
          const run = [...articles];
          let j = i + 1;
          while (j < orderedCells.length && isHiddenCell(orderedCells[j])) {
            run.push(...(rows.get(orderedCells[j]!) ?? []));
            j++;
          }
          if (!run.some(article => due.has(views.get(article)!))) continue;
          const right = findVisibleNeighbor(j, 1);
          if (!left || !right) continue;
          const a = left.getBoundingClientRect();
          const b = right.getBoundingClientRect();
          if (b.top - a.bottom > 24) retry.push(...run);
        } else {
          // `compact` fallback row: cell itself is visible (32px), verify gap to next visible cell
          if (!articles.some(article => due.has(views.get(article)!))) continue;
          const right = findVisibleNeighbor(i + 1, 1);
          if (!right) continue;
          const a = cell.getBoundingClientRect();
          const b = right.getBoundingClientRect();
          if (a.height > 0 && b.top - a.bottom > 24) retry.push(...articles);
        }
      }
    }

    for (const article of new Set(retry)) {
      const view = views.get(article);
      if (!view) continue;
      view.fallback = view.mode === 'hidden' ? 'compact' : 'mask';
      update(article);
    }
  }

  function apply(
    article: HTMLElement,
    key: string,
    author: string,
    reveal: () => void,
    reasonText?: string,
  ) {
    const cell = article.closest<HTMLElement>(cellSelector);
    const current = views.get(article);
    const same = current?.key === key && current.cell === cell;
    const fallback = same ? current.fallback : undefined;
    let mode: Mode = 'mask';
    if (!baseline && cell && column.contains(cell)) {
      // Keep a keyboard user's focus on an accessible reveal button.
      mode = fallback ?? (exclusive(cell, article) && !cell.contains(document.activeElement)
        ? 'hidden' : 'compact');
    }
    if (same && current.mode === mode &&
        (current.effect.host ? current.effect.host.parentNode === article : cell?.style.display === 'none')) {
      current.effect.sync();
      return current.effect.heightDriftPx;
    }

    clear(article);
    const effect = mode === 'hidden' && cell
      ? hideCell(cell, article, () => update(article))
      : mask(article, author, reveal, mode === 'compact', reasonText);
    const view = { key, cell, mode, effect, fallback };
    views.set(article, view);
    if (mode !== 'mask' && (mode === 'hidden' || fallback === 'compact')) {
      pending.add(view);
      frame ??= window.requestAnimationFrame(advanceFrame);
    }
    return effect.heightDriftPx;
  }

  return { apply, clear, reset, releaseMoved, keyOf: (el: HTMLElement) => views.get(el)?.key, count: () => views.size };
}
