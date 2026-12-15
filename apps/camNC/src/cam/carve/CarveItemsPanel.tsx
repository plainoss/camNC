import { Button } from '@wbcnc/ui/components/button';
import { cn } from '@wbcnc/ui/lib/utils';
import { Image, Sparkles, Trash2, Type } from 'lucide-react';
import { itemName, type CarvingItemV1 } from '@/cam/carving';
import { CarvePanelHeader } from './CarveTools';

/** Everything on the board, to pick or delete an item that is hard to reach there. */
export function CarveItemsPanel({
  items,
  selectedId,
  onSelect,
  onDelete,
  onClose,
}: {
  items: CarvingItemV1[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
}) {
  return (
    <>
      <CarvePanelHeader title="Items" onClose={onClose} />
      {items.length ? (
        <ul aria-label="Items" className="grid gap-1">
          {items.map(item => (
            <li
              key={item.id}
              className={cn(
                'flex items-center rounded-[12px] transition-colors',
                selectedId === item.id ? 'bg-secondary-container text-on-secondary-container' : 'hover:bg-on-surface/8'
              )}>
              <button
                className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-2 text-left"
                aria-pressed={selectedId === item.id}
                onClick={() => onSelect(item.id)}>
                {item.generated ? (
                  <Sparkles className="size-4 shrink-0 text-primary" />
                ) : item.art.kind === 'text' ? (
                  <Type className="size-4 shrink-0" />
                ) : (
                  <Image className="size-4 shrink-0" />
                )}
                <span className="truncate">{itemName(item)}</span>
              </button>
              <Button variant="ghost" size="icon" aria-label={`Delete ${itemName(item)}`} onClick={() => onDelete(item.id)}>
                <Trash2 />
              </Button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">Nothing on the board yet. Add lettering, an SVG file or AI artwork from the toolbar.</p>
      )}
      {items.length > 0 && !selectedId && <p className="text-xs text-muted-foreground">Select an item to edit it on the board.</p>}
    </>
  );
}
