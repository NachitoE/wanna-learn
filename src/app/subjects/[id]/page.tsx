import { Suspense } from "react";
import { Workspace } from "@/components/Workspace";

export default function SubjectPage() {
  return (
    <Suspense fallback={null}>
      <Workspace />
    </Suspense>
  );
}
