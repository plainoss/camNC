import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useOpenFile } from './useOpenFile';

const mocks = vi.hoisted(() => ({
  locked: vi.fn(() => false),
  updateToolpath: vi.fn(),
  createJobFromFile: vi.fn(async () => ({ id: 'job' })),
  navigate: vi.fn(),
  info: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
}));

vi.mock('@/cam/machine/camMachine', () => ({ isManufacturingLocked: mocks.locked }));
vi.mock('@/cam/openModelFile', () => ({
  createJobFromFile: mocks.createJobFromFile,
  firstStage: (job: { design?: unknown }) => (job.design ? '/cam/$jobId/design' : '/cam/$jobId/model'),
}));
vi.mock('@/cam/camQueries', () => ({ camKeys: { jobs: ['jobs'] } }));
vi.mock('./dropMessages', () => ({ wrongFileMessage: () => 'wrong file' }));
vi.mock('@/store/store', () => ({ useStore: { getState: () => ({ updateToolpath: mocks.updateToolpath }) } }));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => mocks.navigate }));
vi.mock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries: vi.fn() }) }));
vi.mock('@wbcnc/ui/components/sonner', () => ({ toast: { info: mocks.info, error: mocks.error, success: mocks.success } }));

describe('useOpenFile', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.locked.mockReturnValue(false);
  });

  const open = (file: File) => renderHook(() => useOpenFile()).result.current(file);

  it('loads G-code as the toolpath', async () => {
    await open(new File(['G0 X1'], 'a.gcode'));
    expect(mocks.updateToolpath).toHaveBeenCalledWith('G0 X1', 'a.gcode');
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.success).toHaveBeenCalledOnce();
  });

  it('replaces success toast with toast.error when loaded G-code has safety errors (G20 or bad-feed)', async () => {
    await open(new File(['G20\nG1 X1 F10'], 'inch.gcode'));
    expect(mocks.updateToolpath).toHaveBeenCalledWith('G20\nG1 X1 F10', 'inch.gcode');
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('inch.gcode'));
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('G20'));
    expect(mocks.success).not.toHaveBeenCalled();

    vi.clearAllMocks();
    await open(new File(['G21 G90\nG1 X20 F99999'], 'fast.gcode'));
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('fast.gcode'));
    expect(mocks.error).toHaveBeenCalledWith(expect.stringContaining('99999'));
    expect(mocks.success).not.toHaveBeenCalled();
  });

  it('emits an info warning fallback alongside success for G91 incremental G-code', async () => {
    await open(new File(['G21 G91\nG1 X10 F500'], 'inc.gcode'));
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.success).toHaveBeenCalledOnce();
    expect(mocks.info).toHaveBeenCalledWith(expect.stringContaining('G91'));
  });

  it('opens a design file at its sketch, to be checked and finished', async () => {
    mocks.createJobFromFile.mockResolvedValueOnce({ id: 'job', design: {} } as never);
    await open(new File(['{}'], 'plate.json'));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/cam/$jobId/design', params: { jobId: 'job' } });
  });

  it('says why a file could not become a job', async () => {
    mocks.createJobFromFile.mockRejectedValueOnce(new Error("plate.json isn't a camNC design"));
    await open(new File(['nope'], 'plate.json'));
    expect(mocks.error).toHaveBeenCalledWith("plate.json isn't a camNC design");
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each(['a.gcode', 'a.step', 'a.json'])('refuses %s while a machine job is protected', async name => {
    mocks.locked.mockReturnValue(true);
    await open(new File(['x'], name));
    expect(mocks.info).toHaveBeenCalledOnce();
    expect(mocks.updateToolpath).not.toHaveBeenCalled();
    expect(mocks.createJobFromFile).not.toHaveBeenCalled();
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it('does not replace the toolpath if a run locks while the file is being read', async () => {
    const file = new File(['G0 X1'], 'a.gcode');
    const read = file.text.bind(file);
    file.text = async () => {
      const text = await read();
      mocks.locked.mockReturnValue(true);
      return text;
    };
    await open(file);
    expect(mocks.updateToolpath).not.toHaveBeenCalled();
  });
});
