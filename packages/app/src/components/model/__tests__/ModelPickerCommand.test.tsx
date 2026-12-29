import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { ModelPickerCommand } from '../ModelPickerCommand'

const MODELS = [
  { id: 'useless/demo', displayName: '没用的测试模型', providerName: 'useless' },
  { id: 'team/default', displayName: '办公', providerName: 'team' },
  { id: 'team/pro', displayName: '创作', providerName: 'team' },
  { id: 'team/max', displayName: '代码', providerName: 'team' },
]

describe('ModelPickerCommand team tier detail', () => {
  it('shows the side panel for the highlighted team tier and hides it for a custom model', () => {
    render(
      <ModelPickerCommand
        models={MODELS}
        selectedId="team/default"
        onSelect={vi.fn()}
      />,
    )

    expect(screen.getByText('日常轻量工作。')).toBeTruthy()
    expect(screen.getByText('较低')).toBeTruthy()

    fireEvent.pointerMove(screen.getByText('创作'))
    expect(screen.getByText('中等')).toBeTruthy()

    fireEvent.pointerMove(screen.getByText('没用的测试模型'))
    expect(screen.queryByText('中等')).toBeNull()
    expect(screen.queryByText('日常轻量工作。')).toBeNull()
  })

  it('updates the side panel when the keyboard moves the highlight', () => {
    render(
      <ModelPickerCommand
        models={MODELS}
        selectedId="team/default"
        onSelect={vi.fn()}
      />,
    )

    const input = screen.getByPlaceholderText('搜索模型…')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByText('要结构和语气的文稿。')).toBeTruthy()

    fireEvent.keyDown(input, { key: 'ArrowUp' })
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(screen.queryByText('日常轻量工作。')).toBeNull()
    expect(screen.queryByText('要结构和语气的文稿。')).toBeNull()
  })

  it('does not change the stored model id when the panel is shown', () => {
    const onSelect = vi.fn()
    render(
      <ModelPickerCommand
        models={MODELS}
        selectedId="team/default"
        onSelect={onSelect}
      />,
    )

    fireEvent.click(screen.getByText('代码'))
    expect(onSelect).toHaveBeenCalledWith('team/max')
  })

  it('hides the side panel when search leaves only a custom model', () => {
    render(
      <ModelPickerCommand
        models={MODELS}
        selectedId="team/default"
        onSelect={vi.fn()}
      />,
    )

    fireEvent.change(screen.getByPlaceholderText('搜索模型…'), {
      target: { value: '没用' },
    })
    expect(screen.queryByText('日常轻量工作。')).toBeNull()
    expect(screen.getByText('没用的测试模型')).toBeTruthy()
  })
})
