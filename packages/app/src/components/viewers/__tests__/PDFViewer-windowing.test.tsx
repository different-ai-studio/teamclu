/**
 * Regression: the PDF reader must only mount a bounded window of pages.
 *
 * Rendering every page of a large PDF at once (each a canvas + text layer +
 * annotation layer) exhausted the WebView2 renderer and crashed the app — the
 * "stayed on the reader a while and TeamClu auto-exited" report. These tests
 * pin the windowing: with 100 pages and the viewport on page 1, only the pages
 * near the viewport are real <Page> mounts; the rest are sized placeholders.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import React from 'react'

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: unknown) => (typeof fallback === 'string' ? fallback : _key),
  }),
}))

vi.mock('react-pdf', () => ({
  pdfjs: { GlobalWorkerOptions: {} },
  Document: ({
    onLoadSuccess,
    children,
  }: {
    onLoadSuccess: (arg: { numPages: number }) => void
    children: React.ReactNode
  }) => {
    React.useEffect(() => {
      onLoadSuccess({ numPages: 100 })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    return React.createElement('div', null, children)
  },
  Page: ({
    pageNumber,
    onRenderSuccess,
  }: {
    pageNumber: number
    onRenderSuccess?: (page: { width: number; height: number }) => void
  }) => {
    React.useEffect(() => {
      onRenderSuccess?.({ width: 800, height: 1000 })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])
    return React.createElement('div', { 'data-testid': `pdf-page-${pageNumber}` }, `page ${pageNumber}`)
  },
}))

// data URL with a tiny base64 payload; the mocked Document ignores the bytes.
const CONTENT = 'data:application/pdf;base64,JVBERi0xLjQK'

async function renderViewer() {
  const { default: PDFViewer } = await import('@/components/viewers/PDFViewer')
  return render(
    React.createElement(PDFViewer, {
      content: CONTENT,
      filename: 'big.pdf',
      filePath: '/docs/big.pdf',
    }),
  )
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('PDFViewer page windowing', () => {
  it('mounts only the pages near the viewport, not all 100', async () => {
    renderViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-1')).toBeTruthy())

    // Viewport starts on page 1: window is [1 .. 1+PAGE_WINDOW_AFTER(3)].
    expect(screen.getByTestId('pdf-page-1')).toBeTruthy()
    expect(screen.getByTestId('pdf-page-4')).toBeTruthy()
    expect(screen.queryByTestId('pdf-page-5')).toBeNull()
    expect(screen.queryByTestId('pdf-page-100')).toBeNull()

    // Off-window pages exist as sized placeholders, keeping the scroll layout.
    const placeholder5 = document.querySelector('[data-placeholder-page="5"]')
    expect(placeholder5).toBeTruthy()
    expect(document.querySelector('[data-placeholder-page="100"]')).toBeTruthy()
  })

  it('never mounts more than the window allows, regardless of page count', async () => {
    renderViewer()
    await waitFor(() => expect(screen.getByTestId('pdf-page-1')).toBeTruthy())

    const mounted = document.querySelectorAll('[data-testid^="pdf-page-"]')
    // PAGE_WINDOW_BEFORE(1) + PAGE_WINDOW_AFTER(3) + current = at most 5.
    expect(mounted.length).toBeLessThanOrEqual(5)
  })
})