package com.veyvo.coach.update;

import android.app.job.JobParameters;
import android.app.job.JobService;

/**
 * Job 7301: scheduled when VEYVO leaves the screen with a ready update that Android can install without a
 * prompt (at least 60 s later, not persisted, no deadline). It re-checks every condition when it runs.
 */
public class InstallJobService extends JobService {

    @Override
    public boolean onStartJob(JobParameters params) {
        Updater.get(this).runJob(() -> jobFinished(params, false));
        return true;
    }

    @Override
    public boolean onStopJob(JobParameters params) {
        return false;
    }
}
