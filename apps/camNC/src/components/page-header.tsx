import { Breadcrumb, BreadcrumbItem, BreadcrumbList, BreadcrumbPage } from '@wbcnc/ui/components/breadcrumb';
import { RailButtonSlot } from '@/components/nav/RailButtonSlot';
import { DemoHeaderMark } from '@/lib/demo/DemoHeaderMark';
import { cn } from '@wbcnc/ui/lib/utils';

export function PageHeader({
  title,
  className,
  children,
  hideDemoMark,
}: {
  title: string;
  className?: string;
  children?: React.ReactNode;
  /** For the machine view, which has the full demo bar. */
  hideDemoMark?: boolean;
}) {
  return (
    <header
      className={cn(
        'flex min-h-14 shrink-0 items-center gap-2 z-10 w-full border-b border-outline-variant/50 bg-surface/90 backdrop-blur-md',
        className
      )}>
      <RailButtonSlot className="ml-3" />
      <div className="flex items-center gap-2 px-4">
        <Breadcrumb>
          <BreadcrumbList>
            <BreadcrumbItem>
              <BreadcrumbPage className="text-[1.125rem] font-medium tracking-normal text-on-surface">{title}</BreadcrumbPage>
            </BreadcrumbItem>
          </BreadcrumbList>
        </Breadcrumb>
      </div>
      {children}
      {!hideDemoMark && <DemoHeaderMark />}
    </header>
  );
}
