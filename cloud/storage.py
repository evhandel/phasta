import boto3
from botocore.config import Config
from botocore.exceptions import ClientError
from fastapi import HTTPException


class Storage:
    def __init__(self, env):
        self.bucket = env['S3_BUCKET']
        self.client = boto3.client('s3', endpoint_url=env['S3_ENDPOINT_URL'],
            region_name=env.get('S3_REGION', 'auto'), aws_access_key_id=env['S3_ACCESS_KEY_ID'],
            aws_secret_access_key=env['S3_SECRET_ACCESS_KEY'],
            config=Config(signature_version='s3v4', s3={'addressing_style':env.get('S3_ADDRESSING_STYLE', 'virtual')},
                          connect_timeout=5, read_timeout=10, retries={'max_attempts':2}))

    def location(self, publication, lap, published=False):
        prefix = 'published' if published else 'drafts'
        return {'Bucket': self.bucket, 'Key': f'{prefix}/{publication}/{lap}.gz'}

    def put_url(self, publication, row):
        params = {**self.location(publication, row['lap']), 'ContentType':'application/octet-stream', 'ContentLength':row['size']}
        return self.client.generate_presigned_url('put_object', Params=params, ExpiresIn=300)

    def get_url(self, publication, lap):
        return self.client.generate_presigned_url('get_object', Params=self.location(publication, lap, True), ExpiresIn=300)

    def uploaded(self, publication, row):
        try:
            obj = self.client.get_object(**self.location(publication, row['lap']))
        except ClientError as exc:
            if exc.response['Error']['Code'] in ('404', 'NoSuchKey', 'NotFound'):
                raise HTTPException(409, 'Upload all selected laps before completing the draft') from None
            raise
        with obj['Body'] as stream:
            if obj['ContentLength'] != row['size']:
                raise HTTPException(422, 'Unexpected lap package size')
            data = stream.read(row['size'] + 1)
        return data

    def persist(self, publication, lap, data):
        self.client.put_object(**self.location(publication, lap, True), Body=data, ContentType='application/octet-stream')

    def remove(self, publication, laps, published):
        objects = [{'Key':self.location(publication, lap, published)['Key']} for lap in laps]
        response = self.client.delete_objects(Bucket=self.bucket, Delete={'Objects':objects, 'Quiet':True})
        if response.get('Errors'):
            raise HTTPException(503, 'Object cleanup temporarily unavailable')
