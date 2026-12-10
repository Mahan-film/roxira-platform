import { AppPageSkeleton, PageHeaderSkeleton, TableCardSkeleton } from "@/components/app/page-skeleton";

export default function FxRevaluationLoading() {
  return (
    <AppPageSkeleton>
      <PageHeaderSkeleton actionCount={0} />
      <TableCardSkeleton columns={6} rows={3} />
    </AppPageSkeleton>
  );
}
