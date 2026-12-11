import { AppPageSkeleton, PageHeaderSkeleton, TableCardSkeleton } from "@/components/app/page-skeleton";

export default function InventoryOpeningsLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={1} />
      <TableCardSkeleton columns={3} rows={4} />
    </AppPageSkeleton>
  );
}
