import { AppPageSkeleton, PageHeaderSkeleton, TableCardSkeleton } from "@/components/app/page-skeleton";

export default function PeriodLocksLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={0} />
      <TableCardSkeleton columns={5} rows={4} />
    </AppPageSkeleton>
  );
}
