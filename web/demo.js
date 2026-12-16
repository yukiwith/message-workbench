export function openPrototypeDemo(page = 'board', target) {
  const url = new URL('/prototype/index.html', window.location.origin)
  if (page === 'guide') {
    url.searchParams.set('guide', '1')
    page = 'board'
  }
  url.hash = target ? `${page}/${encodeURIComponent(target)}` : page
  window.open(url.href, '_blank', 'noopener,noreferrer')
}
