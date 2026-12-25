import { Figure } from './Figure';
import { Select } from './Select';
import { useState } from 'react';
import { pageSizes, pageWindow, type PageSize } from './pageWindow';

export function usePagination(total: number) {
  const [requested, setPage] = useState(0);
  const [size, setSize] = useState<PageSize>(10);
  // Clamp immediately on filtering/deletion, and don't restore an obsolete page if rows return.
  const window = pageWindow(total, requested, size);
  if (requested !== window.page) setPage(window.page);
  return { ...window, size, setPage, setSize: (next: PageSize) => { setSize(next); setPage(0); } };
}

export function Pagination({ total, paging, label }: { total: number; paging: ReturnType<typeof usePagination>; label: string }) {
  if (total <= pageSizes[0]) return null;
  return <nav className="workspace-pagination" aria-label={label + ' pagination'}>
    <span aria-live="polite">{paging.start + 1}–{paging.end} of <Figure value={total} /> · Page {paging.page + 1} of {paging.pages}</span>
    <div className="workspace-pagination-controls">
      <Select label="Rows per page" value={String(paging.size)} items={pageSizes.map(size => ({ value: String(size), label: String(size) }))} onChange={value => {
        const size = pageSizes.find(n => n === Number(value));
        if (size) paging.setSize(size);
      }} />
      <button type="button" disabled={paging.page === 0} onClick={() => paging.setPage(paging.page - 1)}>Previous</button>
      <button type="button" disabled={paging.page + 1 >= paging.pages} onClick={() => paging.setPage(paging.page + 1)}>Next</button>
    </div>
  </nav>;
}
