import { AppPageSkeleton, PageHeaderSkeleton, TableCardSkeleton } from "@/components/app/page-skeleton";

export default function SalesReportLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={2} />
      <TableCardSkeleton columns={5} rows={4} />
    </AppPageSkeleton>
  );
}
