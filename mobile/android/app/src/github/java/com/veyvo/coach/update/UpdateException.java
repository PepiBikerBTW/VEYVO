package com.veyvo.coach.update;

/** An updater failure with one of the platform error codes (update_*, no_update; see src/platform.js MESSAGES). */
final class UpdateException extends Exception {

    final String code;

    UpdateException(String code, String message) {
        super(message);
        this.code = code;
    }
}
