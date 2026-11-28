import * as React from 'react';
import {SignText} from './SignPlayer';
export function CourseKnowledge({serviceUrl,lessonId,text}:{serviceUrl:string;lessonId:string;text:string}) {
  return <SignText key={JSON.stringify([serviceUrl,lessonId,text])} source="course" recordId={lessonId} text={text} serviceUrl={serviceUrl}/>;
}
