package com.dali951.mina;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;

public class ApkFileProvider extends ContentProvider {
    private static final String APK_MIME = "application/vnd.android.package-archive";
    private static final String APK_FILE_NAME = "mina-update.apk";
    private static final String APK_REL_PATH = "updates/" + APK_FILE_NAME;

    @Override
    public boolean onCreate() {
        return true;
    }

    private File getApkFile() {
        if (getContext() == null) {
            return null;
        }
        return new File(getContext().getCacheDir(), APK_REL_PATH);
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = getApkFile();
        if (file == null || !file.exists()) {
            throw new FileNotFoundException("Update APK not found at " + APK_REL_PATH);
        }
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override
    public String getType(Uri uri) {
        return APK_MIME;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs, String sortOrder) {
        File file = getApkFile();
        long size = (file != null && file.exists()) ? file.length() : 0L;

        String[] cols = (projection != null && projection.length > 0)
                ? projection
                : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};

        MatrixCursor cursor = new MatrixCursor(cols, 1);
        Object[] row = new Object[cols.length];
        for (int i = 0; i < cols.length; i++) {
            String col = cols[i];
            if (OpenableColumns.DISPLAY_NAME.equals(col)) {
                row[i] = APK_FILE_NAME;
            } else if (OpenableColumns.SIZE.equals(col)) {
                row[i] = size;
            } else {
                row[i] = null;
            }
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("ApkFileProvider is read-only");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("ApkFileProvider is read-only");
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        throw new UnsupportedOperationException("ApkFileProvider is read-only");
    }
}
