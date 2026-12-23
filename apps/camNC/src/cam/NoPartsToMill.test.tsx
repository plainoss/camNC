import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NoPartsToMill } from './NoPartsToMill';

const jobState = vi.hoisted(() => ({ current: undefined as { id: string; carving?: object; design?: object } | undefined }));

vi.mock('@tanstack/react-router', () => ({
  Link: ({ children, to, params }: { children: ReactNode; to: string; params?: { jobId: string } }) => (
    <a href={params ? to.replace('$jobId', params.jobId) : to}>{children}</a>
  ),
}));

vi.mock('./camQueries', () => ({
  useCamJob: () => ({ data: jobState.current }),
}));

afterEach(cleanup);

describe('NoPartsToMill', () => {
  it('points empty carving jobs back to Carve instead of Model', () => {
    jobState.current = { id: 'carve-1', carving: { items: [] } };
    render(<NoPartsToMill jobId="carve-1" />);
    expect(screen.getByText('No shapes are set to cut yet.')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Back to Carve' });
    expect(link.getAttribute('href')).toBe('/cam/carve-1/carve');
  });

  it('points empty STEP model jobs back to Model', () => {
    jobState.current = { id: 'step-1' };
    render(<NoPartsToMill jobId="step-1" />);
    expect(screen.getByText('No part to mill')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Back to the Model step' });
    expect(link.getAttribute('href')).toBe('/cam/step-1/model');
  });
});
