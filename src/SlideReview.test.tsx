import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SlideReview } from './SlideReview';

const baseProps = {
  slides: ['Praise the Lord', 'Forever'],
  languages: ['French'] as const,
  editable: true,
  busy: false,
  notes: {},
};

describe('SlideReview', () => {
  it('shows a placeholder when there are no slides', () => {
    render(
      <SlideReview
        {...baseProps}
        slides={[]}
        drafts={{ French: [] }}
        saved={{ French: [] }}
        onDraftChange={vi.fn()}
        onSaveCell={vi.fn()}
      />,
    );
    expect(screen.getByText(/Select a service item/i)).toBeInTheDocument();
  });

  it('renders source text and an editable cell per slide', () => {
    render(
      <SlideReview
        {...baseProps}
        drafts={{ French: ['Louez le Seigneur', ''] }}
        saved={{ French: [null, null] }}
        onDraftChange={vi.fn()}
        onSaveCell={vi.fn()}
      />,
    );
    expect(screen.getByText('Praise the Lord')).toBeInTheDocument();
    expect(screen.getByLabelText('French slide 1')).toHaveValue('Louez le Seigneur');
  });

  it('calls onDraftChange when typing into a cell', () => {
    const onDraftChange = vi.fn();
    render(
      <SlideReview
        {...baseProps}
        drafts={{ French: ['', ''] }}
        saved={{ French: [null, null] }}
        onDraftChange={onDraftChange}
        onSaveCell={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('French slide 1'), { target: { value: 'Bonjour' } });
    expect(onDraftChange).toHaveBeenCalledWith('French', 0, 'Bonjour');
  });

  it('enables Save only for unsaved non-empty drafts and reports the cell on click', () => {
    const onSaveCell = vi.fn();
    render(
      <SlideReview
        {...baseProps}
        drafts={{ French: ['Louez le Seigneur', ''] }}
        saved={{ French: [null, null] }}
        onDraftChange={vi.fn()}
        onSaveCell={onSaveCell}
      />,
    );
    const saveButtons = screen.getAllByRole('button', { name: 'Save' });
    expect(saveButtons[0]).toBeEnabled();
    expect(saveButtons[1]).toBeDisabled(); // empty draft
    fireEvent.click(saveButtons[0]);
    expect(onSaveCell).toHaveBeenCalledWith('French', 0);
  });

  it('marks a cell saved and disables Save when the draft matches the saved text', () => {
    render(
      <SlideReview
        {...baseProps}
        drafts={{ French: ['Louez le Seigneur', ''] }}
        saved={{ French: [{ text: 'Louez le Seigneur', provenance: 'human' }, null] }}
        onDraftChange={vi.fn()}
        onSaveCell={vi.fn()}
      />,
    );
    expect(screen.getByText(/✓ Saved/)).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Save' })[0]).toBeDisabled();
  });

  it('marks a saved machine draft as unreviewed and keeps Save enabled to approve it', () => {
    const onSaveCell = vi.fn();
    render(
      <SlideReview
        {...baseProps}
        drafts={{ French: ['Louez le Seigneur', ''] }}
        saved={{ French: [{ text: 'Louez le Seigneur', provenance: 'llm' }, null] }}
        onDraftChange={vi.fn()}
        onSaveCell={onSaveCell}
      />,
    );
    expect(screen.queryByText(/✓ Saved/)).not.toBeInTheDocument();
    expect(screen.getByText(/machine draft — not reviewed/)).toBeInTheDocument();
    const save = screen.getAllByRole('button', { name: 'Save' })[0];
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(onSaveCell).toHaveBeenCalledWith('French', 0);
  });

  it("shows the model's note on its cell only", () => {
    render(
      <SlideReview
        {...baseProps}
        drafts={{ French: ['Louez le Seigneur', 'À jamais'] }}
        saved={{ French: [null, null] }}
        notes={{ French: [null, '"Forever" could also be "pour toujours"'] }}
        onDraftChange={vi.fn()}
        onSaveCell={vi.fn()}
      />,
    );
    expect(screen.getAllByText(/📝/)).toHaveLength(1);
    expect(screen.getByText(/could also be "pour toujours"/)).toBeInTheDocument();
  });

  it('disables editing when not editable', () => {
    render(
      <SlideReview
        {...baseProps}
        editable={false}
        drafts={{ French: ['Louez le Seigneur', ''] }}
        saved={{ French: [null, null] }}
        onDraftChange={vi.fn()}
        onSaveCell={vi.fn()}
      />,
    );
    expect(screen.getByLabelText('French slide 1')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
  });
});
