import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import { createRef } from 'react'
import { FileInputButton, type FileInputButtonHandle } from '../FileInputButton'

const platformState = vi.hoisted(() => ({ tauriInvoke: false }))

vi.mock('@/lib/config/platform', () => ({
  capabilities: {
    get tauriInvoke() {
      return platformState.tauriInvoke
    },
  },
}))

const openDialog = vi.fn()
vi.mock('@/lib/workspace/safe-open-dialog', () => ({
  safeOpenDialog: (...args: unknown[]) => openDialog(...args),
}))

const readFile = vi.fn()
const stat = vi.fn()
vi.mock('@tauri-apps/plugin-fs', () => ({
  readFile: (...args: unknown[]) => readFile(...args),
  stat: (...args: unknown[]) => stat(...args),
}))

describe('FileInputButton', () => {
  beforeEach(() => {
    platformState.tauriInvoke = false
    openDialog.mockReset()
    readFile.mockReset()
    stat.mockReset()
    stat.mockResolvedValue({ size: 1024 })
  })

  it('opens a browser file input when Tauri is unavailable', () => {
    const onFilesSelected = vi.fn()
    render(<FileInputButton onFilesSelected={onFilesSelected} />)

    const input = screen.getByTestId('file-input-browser') as HTMLInputElement
    const clickSpy = vi.spyOn(input, 'click')

    fireEvent.click(screen.getByRole('button', { name: /添加附件/ }))
    expect(clickSpy).toHaveBeenCalledTimes(1)
    expect(openDialog).not.toHaveBeenCalled()

    const file = new File(['hello'], 'note.txt', { type: 'text/plain' })
    fireEvent.change(input, { target: { files: [file] } })
    expect(onFilesSelected).toHaveBeenCalledWith([file])
  })

  it('reads desktop paths into File objects on Tauri', async () => {
    platformState.tauriInvoke = true
    openDialog.mockResolvedValue(['/tmp/a.png'])
    readFile.mockResolvedValue(new Uint8Array([1, 2, 3]))
    const onFilesSelected = vi.fn()

    render(<FileInputButton onFilesSelected={onFilesSelected} />)

    fireEvent.click(screen.getByRole('button', { name: /添加附件/ }))
    await vi.waitFor(() => {
      expect(openDialog).toHaveBeenCalledTimes(1)
      expect(stat).toHaveBeenCalledWith('/tmp/a.png')
      expect(readFile).toHaveBeenCalledWith('/tmp/a.png')
      expect(onFilesSelected).toHaveBeenCalledTimes(1)
    })

    const files = onFilesSelected.mock.calls[0][0] as File[]
    expect(files).toHaveLength(1)
    expect(files[0].name).toBe('a.png')
    expect(files[0].type).toBe('image/png')
  })

  it('rejects non-image files over 20MB on web', async () => {
    const onFilesSelected = vi.fn()
    render(<FileInputButton onFilesSelected={onFilesSelected} />)

    const input = screen.getByTestId('file-input-browser') as HTMLInputElement
    const big = new File([new Uint8Array(21 * 1024 * 1024)], 'big.pdf', {
      type: 'application/pdf',
    })
    fireEvent.change(input, { target: { files: [big] } })
    expect(onFilesSelected).not.toHaveBeenCalled()
  })

  it('can hide the trigger and open the picker through a ref', () => {
    const onFilesSelected = vi.fn()
    const ref = createRef<FileInputButtonHandle>()
    render(
      <FileInputButton ref={ref} showTrigger={false} onFilesSelected={onFilesSelected} />,
    )

    expect(screen.queryByRole('button', { name: /添加附件/ })).toBeNull()
    const input = screen.getByTestId('file-input-browser') as HTMLInputElement
    const clickSpy = vi.spyOn(input, 'click')
    ref.current?.openPicker()
    expect(clickSpy).toHaveBeenCalledTimes(1)
  })
})
