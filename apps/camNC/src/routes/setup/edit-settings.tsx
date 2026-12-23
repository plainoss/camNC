import { PageHeader } from '@/components/page-header';
import { Array9, matrix3ToRowMajor } from '@/lib/three-plain';
import { ICamSource, useCamSource, useStore } from '@/store/store';
import { zodResolver } from '@hookform/resolvers/zod';
import { createFileRoute, Link } from '@tanstack/react-router';
import { Button } from '@wbcnc/ui/components/button';
import { Card, CardContent } from '@wbcnc/ui/components/card';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@wbcnc/ui/components/form';
import { toast } from '@wbcnc/ui/components/sonner';
import { Textarea } from '@wbcnc/ui/components/textarea';
import { useForm } from 'react-hook-form';
import { Matrix3, Vector2, Vector3 } from 'three';
import { z } from 'zod';

export const Route = createFileRoute('/setup/edit-settings')({
  component: RouteComponent,
});

const innerSchema = z.object({
  calibration: z.object({
    calibration_matrix: z.array(z.number()).length(9),
    new_camera_matrix: z.array(z.number()).length(9),
    distortion_coefficients: z.array(z.number()).length(5),
  }),
  extrinsics: z.object({
    R: z.array(z.number()).length(9),
    t: z.array(z.number()).length(3),
  }),
  markerPosInCam: z.array(z.array(z.number()).length(2)).optional(),
  markerPositions: z.array(z.array(z.number()).length(3)).length(4),
  arucoTagSize: z.number(),
});

const schema = z.object({
  json: z
    .string()
    .superRefine((data, ctx) => {
      try {
        const calibration = JSON.parse(data);
        const { error } = innerSchema.safeParse(calibration);
        if (error) {
          for (const issue of error.issues) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: issue.path.join('.') + ': ' + issue.message,
            });
          }
        }
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid calibration data',
        });
      }
    })
    .transform(data => JSON.parse(data) as z.infer<typeof innerSchema>)
    .transform(data => {
      return {
        calibration: {
          calibration_matrix: new Matrix3().set(...(data.calibration.calibration_matrix as Array9)),
          new_camera_matrix: new Matrix3().set(...(data.calibration.new_camera_matrix as Array9)),
          distortion_coefficients: data.calibration.distortion_coefficients,
        },
        extrinsics: {
          R: new Matrix3().set(...(data.extrinsics.R as Array9)),
          t: new Vector3().fromArray(data.extrinsics.t),
        },
        markerPositions: data.markerPositions.map(p => new Vector3(...p)),
        markerPosInCam: data.markerPosInCam?.map(p => new Vector2(...p)),
        arucoTagSize: data.arucoTagSize,
      };
    }),
});

function calibToJson(data: ICamSource) {
  if (!data || !data.calibration) return '';
  return JSON.stringify(
    {
      calibration: {
        calibration_matrix: matrix3ToRowMajor(data.calibration!.calibration_matrix),
        new_camera_matrix: matrix3ToRowMajor(data.calibration!.new_camera_matrix),
        distortion_coefficients: data.calibration!.distortion_coefficients,
      },
      extrinsics: {
        R: matrix3ToRowMajor(data.extrinsics!.R),
        t: data.extrinsics!.t.toArray(),
      },
      markerPositions: data.markerPositions?.map(p => p.toArray()),

      markerPosInCam: data.markerPosInCam?.map(p => [p.x, p.y]), //.map(p => p.toArray()),
      arucoTagSize: data.arucoTagSize,
    },
    null,
    2
  );
}

function CalibrationSettingsForm() {
  const camSource = useCamSource();
  const setCalibration = useStore(state => state.setCamSource);
  const form = useForm({
    resolver: zodResolver(schema),
    defaultValues: {
      json: calibToJson(camSource!),
    },
  });
  function onSubmit({ json }: z.infer<typeof schema>) {
    if (camSource) {
      setCalibration({ name: camSource.name, url: camSource.url, maxResolution: camSource.maxResolution, ...json });
      toast.success('Camera settings saved.');
    } else {
      toast.error('No camera source configured yet, cannot save');
    }
  }
  if (!camSource) {
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground">Select or connect a camera source first to inspect its settings.</p>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="outline" size="sm">
            <Link to="/setup/url-entry">Set up a camera</Link>
          </Button>
          <Button asChild variant="ghost" size="sm">
            <Link to="/settings/backup">Backup &amp; restore</Link>
          </Button>
        </div>
      </div>
    );
  }
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
        <p className="text-sm text-muted-foreground">
          The active camera&apos;s calibration as JSON. To move your setup to another computer or app, use{' '}
          <Link to="/settings/backup" className="underline">
            Backup &amp; Restore
          </Link>
          .
        </p>
        <FormField
          control={form.control as any}
          name="json"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Camera Source Configuration</FormLabel>
              <FormControl>
                <Textarea
                  {...field}
                  className="min-h-48 font-mono text-xs"
                  placeholder="Select or connect a camera source first to inspect its settings."
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <Button type="submit">Save</Button>
      </form>
    </Form>
  );
}

function RouteComponent() {
  return (
    <div className="w-full h-full">
      <PageHeader title="Advanced settings" />
      <div className="flex flex-row justify-center px-4 py-6 pb-24 md:pb-8">
        <Card className="w-full max-w-xl">
          <CardContent>
            <CalibrationSettingsForm />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
