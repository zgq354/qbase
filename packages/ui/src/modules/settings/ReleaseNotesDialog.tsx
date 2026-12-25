import type { RefObject } from "react";
import { Dialog, DialogHeader, DialogBody, DialogFooter } from "../../components/Dialog";
import { isAllowedReleaseNotesUrl, type ReleaseNotes } from "@qbase/core/daemon-protocol";

export type ReleaseNotesContent = {
  title: string;
  description: string;
  notes: ReleaseNotes;
};

type Props = ReleaseNotesContent & {
  trigger: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
};

export function ReleaseNotesDialog({ title, description, notes, trigger, onClose }: Props) {
  return (
    <Dialog size="sm" open returnFocusTo={trigger} onOpenChange={open => { if (!open) onClose(); }}>
      <DialogHeader title={title} description={description} />
      <DialogBody>
        <div className="release-notes">
          {notes.summary && <p>{notes.summary}</p>}
          {notes.items && <ul>{notes.items.map((item, i) => <li key={i}>{item}</li>)}</ul>}
          {!notes.summary && !notes.items && <p>可前往完整更新日志查看本次版本的详细变更。</p>}
        </div>
      </DialogBody>
      <DialogFooter>
        {isAllowedReleaseNotesUrl(notes.url) &&
          <a href={notes.url} target="_blank" rel="noopener noreferrer" className="release-notes-link">查看完整更新日志 ↗</a>}
        <button type="button" className="btn-secondary" onClick={onClose}>关闭</button>
      </DialogFooter>
    </Dialog>
  );
}
