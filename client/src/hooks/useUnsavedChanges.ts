import { useCallback, useEffect, useState } from 'react';
import { Modal } from 'antd';

/**
 * Tracks whether the user has changed anything in a drawer or page since it opened,
 * and asks before closing so unsaved work is not lost by accident.
 *
 * - markDirty: call from user edits (a Form's onValuesChange, row edits, file picks).
 *   Values filled in by code (setFieldsValue on open) do not call it.
 * - confirmClose(close, alsoDirty): closes at once when nothing changed, otherwise asks
 *   first. alsoDirty covers edits held elsewhere, e.g. a table row being edited.
 * The flag clears whenever the drawer opens or `resetKey` (e.g. the record) changes.
 */
export function useUnsavedChanges(open: boolean, resetKey?: unknown) {
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (open) setDirty(false);
  }, [open, resetKey]);

  const markDirty = useCallback(() => setDirty(true), []);

  const confirmClose = useCallback((close: () => void, alsoDirty = false) => {
    if (!dirty && !alsoDirty) {
      close();
      return;
    }
    Modal.confirm({
      title: 'Discard unsaved changes?',
      content: 'Changes you have not saved will be lost.',
      okText: 'Discard',
      okButtonProps: { danger: true },
      cancelText: 'Keep editing',
      onOk: close,
    });
  }, [dirty]);

  return { dirty, markDirty, setDirty, confirmClose };
}
