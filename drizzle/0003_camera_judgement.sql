CREATE TABLE "camera_judgement" (
	"camera_id" text NOT NULL,
	"image_updated_at" timestamp with time zone NOT NULL,
	"lake" text,
	"usable" boolean NOT NULL,
	"problem" text,
	"cover" text,
	"grade" "visibility_grade",
	"model" text NOT NULL,
	"prompt_version" smallint NOT NULL,
	"judged_at" timestamp with time zone NOT NULL,
	CONSTRAINT "camera_judgement_camera_id_image_updated_at_pk" PRIMARY KEY("camera_id","image_updated_at")
);
--> statement-breakpoint
CREATE INDEX "camera_judgement_image_updated_at_idx" ON "camera_judgement" USING btree ("image_updated_at");