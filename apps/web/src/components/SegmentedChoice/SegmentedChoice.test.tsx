import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SegmentedChoice } from './SegmentedChoice';

const options = [
  { value: 15, label: '15 min' },
  { value: 30, label: '30 min' },
  { value: 60, label: '1 hour' },
] as const;

describe('SegmentedChoice', () => {
  it('names its choices as one group and marks the chosen one', () => {
    render(<SegmentedChoice legend="Snooze" options={options} value={30} onChange={vi.fn()} />);
    expect(screen.getByRole('group', { name: 'Snooze' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '30 min' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '15 min' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('chooses another value, and leaves the chosen one alone', () => {
    const onChange = vi.fn();
    render(<SegmentedChoice legend="Snooze" options={options} value={30} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: '30 min' }));
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '1 hour' }));
    expect(onChange).toHaveBeenCalledWith(60);
  });
});
