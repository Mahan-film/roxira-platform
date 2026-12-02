import { AppPageSkeleton, PageHeaderSkeleton, TableCardSkeleton } from "@/components/app/page-skeleton";

export default function SalesReturnsLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={0} />
      <TableCardSkeleton columns={3} rows={3} />
    </AppPageSkeleton>
  );
}
