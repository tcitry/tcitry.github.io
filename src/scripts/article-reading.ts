let activeArticle: HTMLElement | undefined;
let dispose: (() => void) | undefined;

function enhanceArticle() {
  const article = document.querySelector<HTMLElement>('[data-article-reading]');
  const dialog = document.querySelector<HTMLDialogElement>('[data-article-media-viewer]');
  if (!article || article === activeArticle || !dialog || typeof dialog.showModal !== 'function') return;
  dispose?.();
  activeArticle = article;

  const viewport = dialog.querySelector<HTMLElement>('[data-media-viewport]')!;
  const size = dialog.querySelector<HTMLButtonElement>('[data-media-size]')!;
  const close = dialog.querySelector<HTMLButtonElement>('[data-media-close]')!;
  const controller = new AbortController();
  const {signal} = controller;
  const excluded = 'a, button, [data-demo], [data-book-island], [data-blog-code], .book-image, [data-no-media-zoom]';
  const figures = new WeakMap<Element, HTMLButtonElement>();
  const tables = new WeakMap<Element, HTMLElement>();
  let restoreMedia: (() => void) | undefined;

  function resetViewer() {
    restoreMedia?.();
    restoreMedia = undefined;
    viewport!.replaceChildren();
    size!.setAttribute('aria-pressed', 'false');
  }

  function enableViewer(source: HTMLElement, anchor = source) {
    if (figures.has(source) || source.closest(excluded)) return;
    const imageSource = source instanceof HTMLImageElement;
    const codeControls = imageSource ? null : source.closest('[data-book-code-block]')
      ?.querySelector<HTMLElement>(':scope > [data-book-code-ui]');
    const frame = codeControls ?? document.createElement(imageSource ? 'span' : 'div');
    if (!codeControls) {
      frame.className = 'article-zoom-frame';
      anchor.before(frame);
      frame.append(anchor);
    }
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.textContent = '放大';
    const label = source instanceof HTMLImageElement ? source.alt.trim() : 'Mermaid 图';
    trigger.setAttribute('aria-label', label ? `放大：${label}` : '放大图片');
    trigger.setAttribute('aria-haspopup', 'dialog');
    trigger.className = 'article-zoom-trigger';
    trigger.setAttribute('data-pagefind-ignore', '');
    figures.set(source, trigger);
    const copy = codeControls?.querySelector('[data-book-code-copy]');
    if (copy) copy.before(trigger);
    else frame.append(trigger);

    function open() {
      if (dialog!.open) return;
      if (source instanceof HTMLImageElement) {
        const image = new Image();
        image.src = source.currentSrc || source.src;
        image.alt = source.alt;
        viewport!.append(image);
      } else {
        const svg = source.querySelector('svg');
        if (!svg) return;
        // Keep a single live SVG so Mermaid marker and label IDs stay unique.
        const placeholder = document.createElement('span');
        placeholder.style.display = 'block';
        placeholder.style.height = `${svg.getBoundingClientRect().height}px`;
        svg.replaceWith(placeholder);
        viewport!.append(svg);
        restoreMedia = () => { if (placeholder.isConnected) placeholder.replaceWith(svg); };
      }
      dialog!.showModal();
      viewport!.scrollTo(0, 0);
    }

    trigger.addEventListener('click', open, {signal});
    if (source instanceof HTMLImageElement) {
      source.addEventListener('click', (event) => {
        event.stopImmediatePropagation();
        trigger.focus({preventScroll: true});
        open();
      }, {capture: true, signal});
      source.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        trigger.focus({preventScroll: true});
        open();
      }, {capture: true, signal});
    }
  }

  function prepareImage(image: HTMLImageElement) {
    if (image.closest(excluded) || image.hasAttribute('data-image-zoom-disabled')) return;
    // The theme already offers image zoom. Use one viewer for article images and diagrams.
    image.setAttribute('data-image-zoom-disabled', '');
    enableViewer(image, image.closest('picture') ?? image);
  }

  function updateTable(scroller: HTMLElement) {
    const frame = tables.get(scroller);
    if (!frame) return;
    frame.toggleAttribute('data-more-left', scroller.scrollLeft > 1);
    frame.toggleAttribute('data-more-right', scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft > 1);
  }

  const tableResize = new ResizeObserver((entries) => {
    for (const {target} of entries) {
      const scroller = target.closest<HTMLElement>('.table-scroll');
      if (scroller) updateTable(scroller);
    }
  });

  function prepareTables() {
    for (const scroller of article!.querySelectorAll<HTMLElement>('.table-scroll')) {
      const table = scroller.querySelector('table');
      if (!table || tables.has(scroller) || scroller.closest(excluded)) continue;
      const frame = document.createElement('div');
      frame.className = 'article-table-frame';
      tables.set(scroller, frame);
      scroller.before(frame);
      frame.append(scroller);
      scroller.addEventListener('scroll', () => updateTable(scroller), {passive: true, signal});
      tableResize.observe(scroller);
      tableResize.observe(table);
      updateTable(scroller);
    }
  }

  function prepareDiagrams() {
    for (const diagram of article!.querySelectorAll<HTMLElement>('pre.mermaid')) {
      if (diagram.querySelector('svg')) enableViewer(diagram);
      const trigger = figures.get(diagram);
      if (trigger) trigger.hidden = !diagram.querySelector('svg') && !dialog!.open;
    }
  }

  close.addEventListener('click', () => dialog.close(), {signal});
  dialog.addEventListener('close', resetViewer, {signal});
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  }, {signal});
  size.addEventListener('click', () => {
    size.setAttribute('aria-pressed', String(size.getAttribute('aria-pressed') !== 'true'));
    viewport.scrollTo(0, 0);
  }, {signal});
  article.querySelectorAll<HTMLImageElement>('img[alt]:not([alt=""])').forEach(prepareImage);
  prepareTables();
  prepareDiagrams();
  // Mermaid injects its SVG asynchronously, and the theme wraps MDX tables in the browser.
  const contentChanges = new MutationObserver(() => {
    prepareTables();
    prepareDiagrams();
  });
  contentChanges.observe(article, {childList: true, subtree: true});
  dispose = () => {
    contentChanges.disconnect();
    tableResize.disconnect();
    if (dialog.open) dialog.close();
    resetViewer();
    controller.abort();
    activeArticle = undefined;
    dispose = undefined;
  };
}

enhanceArticle();
document.addEventListener('astro:before-swap', () => dispose?.());
document.addEventListener('astro:page-load', enhanceArticle);
